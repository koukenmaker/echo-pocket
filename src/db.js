/**
 * IndexedDB storage layer for EchoPocket.
 *
 * Stores:
 * - playlists: { id, name, createdAt, updatedAt }
 * - tracks:    { id, playlistId, title, fileName, mimeType, size, duration, position, order, addedAt }
 * - blobs:     { id, blob, mimeType, size }   (also read directly by sw.js for 206 Range streaming!)
 * - meta:      { key, value }                 (settings, lastPlayback, etc.)
 */

import { compareNatural, generateId } from './utils.js';

export const DB_NAME = 'echo-pocket-db';
export const DB_VERSION = 1;

export const DEFAULT_SETTINGS = Object.freeze({
  skipSeconds: 5,
  playbackRate: 1.0,
  lockScreenMode: 'skip', // 'skip' (5秒戻し/進み) | 'track' (曲送り/曲戻し)
  repeatMode: 'sequential', // 'sequential' | 'all' | 'one'
  theme: 'auto', // 'auto' | 'light' | 'dark'
  iosBannerDismissed: false,
});

let dbPromise = null;

export function openDatabase() {
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);

    req.onupgradeneeded = (event) => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains('playlists')) {
        db.createObjectStore('playlists', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('tracks')) {
        const trackStore = db.createObjectStore('tracks', { keyPath: 'id' });
        trackStore.createIndex('playlistId', 'playlistId', { unique: false });
      }
      if (!db.objectStoreNames.contains('blobs')) {
        db.createObjectStore('blobs', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('meta')) {
        db.createObjectStore('meta', { keyPath: 'key' });
      }
    };

    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      db.onclose = () => {
        dbPromise = null;
      };
      resolve(db);
    };

    req.onerror = () => {
      dbPromise = null;
      reject(req.error || new Error('IndexedDBを開けませんでした。'));
    };
  });

  return dbPromise;
}

function runTx(storeNames, mode, executor) {
  return openDatabase().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(storeNames, mode);
        let result;
        tx.oncomplete = () => resolve(result);
        tx.onerror = () => reject(tx.error || new Error('データベース操作に失敗しました。'));
        tx.onabort = () => reject(tx.error || new Error('データベース操作が中断されました。'));
        try {
          const maybePromise = executor(tx, (val) => {
            result = val;
          });
          if (maybePromise && typeof maybePromise.then === 'function') {
            maybePromise.then((val) => {
              if (val !== undefined) result = val;
            }).catch((err) => {
              try {
                tx.abort();
              } catch {
                // ignore abort errors
              }
              reject(err);
            });
          }
        } catch (err) {
          try {
            tx.abort();
          } catch {
            // ignore
          }
          reject(err);
        }
      })
  );
}

function reqToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// --- Settings & Meta ---

export async function getMeta(key, fallback = null) {
  const db = await openDatabase();
  const tx = db.transaction('meta', 'readonly');
  const rec = await reqToPromise(tx.objectStore('meta').get(key));
  return rec ? rec.value : fallback;
}

export async function setMeta(key, value) {
  await runTx('meta', 'readwrite', (tx) => {
    tx.objectStore('meta').put({ key, value });
  });
}

export async function getSettings() {
  const saved = await getMeta('settings', {});
  return { ...DEFAULT_SETTINGS, ...(saved || {}) };
}

export async function saveSettings(partial) {
  const current = await getSettings();
  const merged = { ...current, ...partial };
  await setMeta('settings', merged);
  return merged;
}

export async function getLastPlayback() {
  return getMeta('lastPlayback', null);
}

export async function saveLastPlayback(state) {
  await setMeta('lastPlayback', {
    ...state,
    updatedAt: Date.now(),
  });
}

// --- Playlists ---

export async function listPlaylists() {
  const db = await openDatabase();
  const tx = db.transaction('playlists', 'readonly');
  const all = await reqToPromise(tx.objectStore('playlists').getAll());
  return all.sort((a, b) => a.createdAt - b.createdAt);
}

export async function createPlaylist(name) {
  const now = Date.now();
  const playlist = {
    id: generateId('pl'),
    name: (name || '新しいプレイリスト').trim(),
    createdAt: now,
    updatedAt: now,
  };
  await runTx('playlists', 'readwrite', (tx) => {
    tx.objectStore('playlists').put(playlist);
  });
  return playlist;
}

export async function renamePlaylist(playlistId, newName) {
  const trimmed = (newName || '').trim();
  if (!trimmed) return null;
  let updated = null;
  await runTx('playlists', 'readwrite', (tx) => {
    const store = tx.objectStore('playlists');
    const req = store.get(playlistId);
    req.onsuccess = () => {
      if (!req.result) return;
      updated = { ...req.result, name: trimmed, updatedAt: Date.now() };
      store.put(updated);
    };
  });
  return updated;
}

export async function deletePlaylist(playlistId) {
  const tracks = await listTracksByPlaylist(playlistId);
  await runTx(['playlists', 'tracks', 'blobs'], 'readwrite', (tx) => {
    tx.objectStore('playlists').delete(playlistId);
    const trackStore = tx.objectStore('tracks');
    const blobStore = tx.objectStore('blobs');
    for (const track of tracks) {
      trackStore.delete(track.id);
      blobStore.delete(track.id);
    }
  });
}

// --- Tracks & Audio Blobs ---

export async function listAllTracks() {
  const db = await openDatabase();
  const tx = db.transaction('tracks', 'readonly');
  return reqToPromise(tx.objectStore('tracks').getAll());
}

export async function listTracksByPlaylist(playlistId) {
  const db = await openDatabase();
  const tx = db.transaction('tracks', 'readonly');
  const index = tx.objectStore('tracks').index('playlistId');
  const tracks = await reqToPromise(index.getAll(playlistId));
  return tracks.sort((a, b) => {
    if (a.order !== b.order) return a.order - b.order;
    return compareNatural(a.title, b.title);
  });
}

export async function getTrack(trackId) {
  const db = await openDatabase();
  const tx = db.transaction('tracks', 'readonly');
  return reqToPromise(tx.objectStore('tracks').get(trackId));
}

export async function getAudioBlobRecord(trackId) {
  const db = await openDatabase();
  const tx = db.transaction('blobs', 'readonly');
  return reqToPromise(tx.objectStore('blobs').get(trackId));
}

/**
 * Save a single track metadata + binary Blob atomically.
 */
export async function addTrackWithBlob({
  playlistId,
  title,
  fileName,
  mimeType,
  blob,
  duration = 0,
  order = 0,
}) {
  const id = generateId('trk');
  const typedBlob = blob.type === mimeType ? blob : blob.slice(0, blob.size, mimeType);
  const track = {
    id,
    playlistId,
    title,
    fileName,
    mimeType,
    size: typedBlob.size,
    duration,
    position: 0,
    order,
    addedAt: Date.now(),
  };

  await runTx(['tracks', 'blobs', 'playlists'], 'readwrite', (tx) => {
    tx.objectStore('tracks').put(track);
    tx.objectStore('blobs').put({
      id,
      blob: typedBlob,
      mimeType,
      size: typedBlob.size,
    });
    const plStore = tx.objectStore('playlists');
    const plReq = plStore.get(playlistId);
    plReq.onsuccess = () => {
      if (plReq.result) {
        plStore.put({ ...plReq.result, updatedAt: Date.now() });
      }
    };
  });

  return track;
}

export async function updateTrackMeta(trackId, patch) {
  let updated = null;
  await runTx('tracks', 'readwrite', (tx) => {
    const store = tx.objectStore('tracks');
    const req = store.get(trackId);
    req.onsuccess = () => {
      if (!req.result) return;
      updated = { ...req.result, ...patch };
      store.put(updated);
    };
  });
  return updated;
}

export async function deleteTrack(trackId) {
  await runTx(['tracks', 'blobs'], 'readwrite', (tx) => {
    tx.objectStore('tracks').delete(trackId);
    tx.objectStore('blobs').delete(trackId);
  });
}

export async function reorderTracks(playlistId, orderedTrackIds) {
  await runTx('tracks', 'readwrite', (tx) => {
    const store = tx.objectStore('tracks');
    orderedTrackIds.forEach((id, idx) => {
      const req = store.get(id);
      req.onsuccess = () => {
        if (req.result && req.result.playlistId === playlistId) {
          store.put({ ...req.result, order: idx });
        }
      };
    });
  });
}

export async function sortPlaylistTracksByName(playlistId) {
  const tracks = await listTracksByPlaylist(playlistId);
  const sorted = [...tracks].sort((a, b) => compareNatural(a.title, b.title));
  await reorderTracks(
    playlistId,
    sorted.map((t) => t.id)
  );
  return sorted;
}

export async function clearAllData() {
  await runTx(['playlists', 'tracks', 'blobs', 'meta'], 'readwrite', (tx) => {
    tx.objectStore('playlists').clear();
    tx.objectStore('tracks').clear();
    tx.objectStore('blobs').clear();
    tx.objectStore('meta').clear();
  });
}

// --- Storage Persistence & Quota ---

export async function requestPersistentStorage() {
  if (typeof navigator === 'undefined' || !navigator.storage) {
    return { supported: false, persisted: false };
  }
  try {
    let persisted = false;
    if (typeof navigator.storage.persisted === 'function') {
      persisted = await navigator.storage.persisted();
    }
    if (!persisted && typeof navigator.storage.persist === 'function') {
      persisted = await navigator.storage.persist();
    }
    return { supported: true, persisted };
  } catch {
    return { supported: false, persisted: false };
  }
}

export async function getStorageSummary() {
  const [tracks, playlists] = await Promise.all([listAllTracks(), listPlaylists()]);
  const audioBytes = tracks.reduce((sum, t) => sum + (t.size || 0), 0);

  let quota = null;
  let usage = null;
  let persisted = null;

  if (typeof navigator !== 'undefined' && navigator.storage) {
    try {
      if (typeof navigator.storage.estimate === 'function') {
        const est = await navigator.storage.estimate();
        quota = est.quota ?? null;
        usage = est.usage ?? null;
      }
      if (typeof navigator.storage.persisted === 'function') {
        persisted = await navigator.storage.persisted();
      }
    } catch {
      // ignore storage API errors
    }
  }

  return {
    playlistCount: playlists.length,
    trackCount: tracks.length,
    audioBytes,
    usage,
    quota,
    persisted,
  };
}
