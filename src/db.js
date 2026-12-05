/**
 * IndexedDB storage layer for EchoPocket.
 *
 * Stores (kept at DB_VERSION 1 so sw.js and app.js never hit schema lockouts):
 * - playlists: { id, name, parentId (null = root), createdAt, updatedAt }
 * - tracks:    { id, playlistId ('__root__' or folder id), title, fileName, mimeType, size, duration, position, order, addedAt }
 * - blobs:     { id, blob, mimeType, size }   (also read directly by sw.js for 206 Range streaming)
 * - meta:      { key, value }                 (settings, lastPlayback, etc.)
 */

import { compareNatural, generateId, pushHistoryEntry } from './utils.js';

export const DB_NAME = 'echo-pocket-db';
export const DB_VERSION = 1;
export const ROOT_FOLDER_ID = '__root__';
export const MAX_HISTORY_ITEMS = 5;

export const DEFAULT_SETTINGS = Object.freeze({
  skipSeconds: 5,
  playbackRate: 1.0,
  lockScreenMode: 'skip', // 'skip' (秒スキップ) | 'track' (曲送り/曲戻し)
  repeatMode: 'sequential', // 'sequential' | 'all' | 'one'
  theme: 'auto', // 'auto' | 'light' | 'dark'
  iosBannerDismissed: false,
});

let dbPromise = null;

export function openDatabase() {
  if (dbPromise) return dbPromise;

  let settledSyncError = false;
  let promise;
  promise = new Promise((resolve, reject) => {
    let req;
    try {
      req = indexedDB.open(DB_NAME, DB_VERSION);
    } catch (err) {
      settledSyncError = true;
      reject(err);
      return;
    }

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
        if (dbPromise === promise) dbPromise = null;
      };
      db.onclose = () => {
        if (dbPromise === promise) dbPromise = null;
      };
      resolve(db);
    };

    req.onerror = () => {
      if (dbPromise === promise) dbPromise = null;
      reject(req.error || new Error('IndexedDBを開けませんでした。'));
    };

    req.onblocked = () => {
      if (dbPromise === promise) dbPromise = null;
      reject(
        new Error('データベースが他の画面で使用中です。しばらくしてから再試行してください。')
      );
    };
  });

  if (!settledSyncError) {
    dbPromise = promise;
  }
  return promise;
}

function isStaleDbError(err) {
  const name = err?.name || '';
  const msg = String(err?.message || '');
  return (
    name === 'InvalidStateError' ||
    name === 'UnknownError' ||
    /closing|closed|connection|lost|terminated/i.test(msg)
  );
}

async function withDbRetry(operation) {
  let openedPromise = null;
  let openedDb = null;
  try {
    openedPromise = openDatabase();
    openedDb = await openedPromise;
    return await operation(openedDb);
  } catch (err) {
    if (!isStaleDbError(err)) throw err;
    if (openedDb) {
      try {
        openedDb.close();
      } catch {
        // ignore
      }
    }
    if (dbPromise === openedPromise) {
      dbPromise = null;
    }
    const freshDb = await openDatabase();
    return operation(freshDb);
  }
}

function runTx(storeNames, mode, executor) {
  return withDbRetry(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(storeNames, mode);
        let result;
        let lastRequestError = null;
        let settled = false;

        const settleResolve = (val) => {
          if (settled) return;
          settled = true;
          resolve(val);
        };
        const settleReject = (err) => {
          if (settled) return;
          settled = true;
          reject(err);
        };

        const failTx = (err) => {
          lastRequestError = err;
          try {
            tx.abort();
          } catch {
            // ignore
          }
          settleReject(err);
        };

        tx.oncomplete = () => settleResolve(result);
        tx.onerror = (event) => {
          const reqErr = event?.target?.error || tx.error;
          if (reqErr) lastRequestError = reqErr;
        };
        tx.onabort = () => {
          settleReject(
            tx.error || lastRequestError || new Error('データベース操作が中断されました。')
          );
        };
        try {
          const maybePromise = executor(
            tx,
            (val) => {
              result = val;
            },
            failTx
          );
          if (maybePromise && typeof maybePromise.then === 'function') {
            maybePromise
              .then((val) => {
                if (val !== undefined) result = val;
              })
              .catch(failTx);
          }
        } catch (err) {
          failTx(err);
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
  const rec = await withDbRetry((db) => {
    const tx = db.transaction('meta', 'readonly');
    return reqToPromise(tx.objectStore('meta').get(key));
  });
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
  return runTx('meta', 'readwrite', (tx, setResult) => {
    const store = tx.objectStore('meta');
    const req = store.get('settings');
    req.onsuccess = () => {
      const current = { ...DEFAULT_SETTINGS, ...(req.result?.value || {}) };
      const merged = { ...current, ...partial };
      store.put({ key: 'settings', value: merged });
      setResult(merged);
    };
  });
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

// --- Hierarchical Folders (Playlists) ---

export async function listPlaylists() {
  const all = await withDbRetry((db) => {
    const tx = db.transaction('playlists', 'readonly');
    return reqToPromise(tx.objectStore('playlists').getAll());
  });
  return all
    .map((p) => ({ ...p, parentId: p.parentId ?? null }))
    .sort((a, b) => compareNatural(a.name, b.name));
}

export async function createPlaylist(name, parentId = null) {
  const now = Date.now();
  const normalizedParent = !parentId || parentId === ROOT_FOLDER_ID ? null : parentId;
  const trimmedName = String(name ?? '').trim();
  const playlist = {
    id: generateId('pl'),
    name: trimmedName || '新しいフォルダ',
    parentId: normalizedParent,
    createdAt: now,
    updatedAt: now,
  };
  await runTx('playlists', 'readwrite', (tx, _setResult, fail) => {
    const store = tx.objectStore('playlists');
    if (normalizedParent === null) {
      store.put(playlist);
      return;
    }
    const parentReq = store.get(normalizedParent);
    parentReq.onsuccess = () => {
      if (!parentReq.result) {
        fail(new Error('親フォルダが見つかりませんでした。'));
        return;
      }
      store.put(playlist);
    };
  });
  return playlist;
}

export async function renamePlaylist(playlistId, newName) {
  const trimmed = (newName || '').trim();
  if (!trimmed) return null;
  return runTx('playlists', 'readwrite', (tx, setResult) => {
    setResult(null);
    const store = tx.objectStore('playlists');
    const req = store.get(playlistId);
    req.onsuccess = () => {
      if (!req.result) return;
      const updated = {
        ...req.result,
        parentId: req.result.parentId ?? null,
        name: trimmed,
        updatedAt: Date.now(),
      };
      store.put(updated);
      setResult(updated);
    };
  });
}

/**
 * Find or create a nested folder path (e.g. ['英語のハノン', 'Unit 1']) under `baseParentId`.
 */
export async function ensureFolderPath(segments, baseParentId = null) {
  const normalizedBase = !baseParentId || baseParentId === ROOT_FOLDER_ID ? null : baseParentId;
  const normalizedSegments = [];
  for (const rawSeg of segments || []) {
    const seg = String(rawSeg || '').trim().normalize('NFC');
    if (seg) normalizedSegments.push(seg);
  }
  if (normalizedSegments.length === 0) return null;

  return runTx('playlists', 'readwrite', (tx, setResult, fail) => {
    setResult(null);
    const store = tx.objectStore('playlists');
    const allReq = store.getAll();
    allReq.onsuccess = () => {
      const allFolders = (allReq.result || []).map((p) => ({
        ...p,
        parentId: p.parentId ?? null,
      }));
      if (normalizedBase !== null && !allFolders.some((f) => f.id === normalizedBase)) {
        fail(new Error('親フォルダが見つかりませんでした。'));
        return;
      }

      let parentId = normalizedBase;
      let currentFolder = null;
      for (const seg of normalizedSegments) {
        let match = allFolders.find(
          (f) => (f.parentId ?? null) === parentId && String(f.name || '').normalize('NFC') === seg
        );
        if (!match) {
          const now = Date.now();
          match = {
            id: generateId('pl'),
            name: seg,
            parentId,
            createdAt: now,
            updatedAt: now,
          };
          store.put(match);
          allFolders.push(match);
        }
        currentFolder = match;
        parentId = match.id;
      }
      setResult(currentFolder);
    };
  });
}

/**
 * Return breadcrumb path array [topFolder, ..., targetFolder] for a folder ID.
 */
export function buildFolderBreadcrumbs(allFolders, folderId) {
  if (!folderId || folderId === ROOT_FOLDER_ID) return [];
  const byId = new Map(allFolders.map((f) => [f.id, f]));
  const chain = [];
  const visited = new Set();
  let cur = byId.get(folderId);
  while (cur && !visited.has(cur.id)) {
    visited.add(cur.id);
    chain.unshift(cur);
    cur = cur.parentId ? byId.get(cur.parentId) : null;
  }
  return chain;
}

/**
 * Collect folderId and all its nested descendant folder IDs.
 */
export function collectDescendantFolderIds(allFolders, folderId) {
  const result = [folderId];
  const queue = [folderId];
  const seen = new Set(result);
  while (queue.length > 0) {
    const cur = queue.shift();
    for (const f of allFolders) {
      if ((f.parentId ?? null) === cur && !seen.has(f.id)) {
        seen.add(f.id);
        result.push(f.id);
        queue.push(f.id);
      }
    }
  }
  return result;
}

/**
 * Validate whether moving `folderId` under `targetParentId` (null = root) is legal
 * (prevents moving a folder into itself, into one of its descendants, or into its current parent).
 */
export function canMoveFolder(allFolders, folderId, targetParentId) {
  if (!folderId || folderId === ROOT_FOLDER_ID) return false;
  const folder = allFolders.find((f) => f.id === folderId);
  if (!folder) return false;

  const normalizedTarget =
    !targetParentId || targetParentId === ROOT_FOLDER_ID ? null : targetParentId;
  if ((folder.parentId ?? null) === normalizedTarget) return false;
  if (normalizedTarget === folderId) return false;

  if (normalizedTarget !== null) {
    if (!allFolders.some((f) => f.id === normalizedTarget)) return false;
    const descendants = new Set(collectDescendantFolderIds(allFolders, folderId));
    if (descendants.has(normalizedTarget)) return false;
  }
  return true;
}

/**
 * Flatten folders into depth-first natural-sorted indented tree entries:
 * `[{ folder, depth }]` (depth 0 = top-level folder).
 */
export function buildIndentedFolderTree(allFolders) {
  const byParent = new Map();
  for (const f of allFolders) {
    const key = f.parentId ?? null;
    const list = byParent.get(key) || [];
    list.push(f);
    byParent.set(key, list);
  }
  for (const list of byParent.values()) {
    list.sort((a, b) => compareNatural(a.name, b.name));
  }

  const out = [];
  const visited = new Set();

  const walk = (parentId, depth) => {
    const children = byParent.get(parentId) || [];
    for (const child of children) {
      if (visited.has(child.id)) continue;
      visited.add(child.id);
      out.push({ folder: child, depth });
      walk(child.id, depth + 1);
    }
  };

  walk(null, 0);
  return out;
}

/**
 * Compute next monotonically increasing track order value so deletions never cause collisions.
 */
export function getNextTrackOrder(existingTracks) {
  if (!Array.isArray(existingTracks) || existingTracks.length === 0) return 0;
  let maxOrder = -1;
  for (const t of existingTracks) {
    if (Number.isFinite(t?.order) && t.order > maxOrder) {
      maxOrder = t.order;
    }
  }
  return maxOrder + 1;
}

/**
 * Move a folder under a new parent folder (or null for root) atomically.
 */
export async function moveFolder(folderId, targetParentId) {
  const normalizedTarget =
    !targetParentId || targetParentId === ROOT_FOLDER_ID ? null : targetParentId;

  return runTx('playlists', 'readwrite', (tx, setResult) => {
    setResult(null);
    const store = tx.objectStore('playlists');
    const allReq = store.getAll();
    allReq.onsuccess = () => {
      const allFolders = (allReq.result || []).map((p) => ({
        ...p,
        parentId: p.parentId ?? null,
      }));
      if (!canMoveFolder(allFolders, folderId, normalizedTarget)) {
        return;
      }
      const existing = allFolders.find((f) => f.id === folderId);
      if (!existing) return;
      const updated = {
        ...existing,
        parentId: normalizedTarget,
        updatedAt: Date.now(),
      };
      store.put(updated);
      setResult(updated);
    };
  });
}

/**
 * Move one or more tracks into `targetFolderId` (null or ROOT_FOLDER_ID for root),
 * preserving their relative order, Favorites flag, resume position, and Play History.
 */
export async function moveTracks(trackIds, targetFolderId) {
  const ids = Array.from(new Set((trackIds || []).filter(Boolean)));
  if (ids.length === 0) return 0;

  const targetKey = !targetFolderId || targetFolderId === ROOT_FOLDER_ID ? ROOT_FOLDER_ID : targetFolderId;

  return runTx(['tracks', 'playlists', 'meta'], 'readwrite', (tx, setResult, fail) => {
    setResult(0);
    const trackStore = tx.objectStore('tracks');
    const plStore = tx.objectStore('playlists');
    const metaStore = tx.objectStore('meta');

    const performMove = (targetPlaylistRecord) => {
      const destReq = trackStore.index('playlistId').getAll(targetKey);
      destReq.onsuccess = () => {
        let nextOrder = getNextTrackOrder(destReq.result || []);
        let moved = 0;
        const movedIds = new Set();
        let remaining = ids.length;

        const finishMetaAndFolder = () => {
          if (moved > 0 && targetPlaylistRecord) {
            plStore.put({ ...targetPlaylistRecord, updatedAt: Date.now() });
          }
          if (movedIds.size > 0) {
            const lastReq = metaStore.get('lastPlayback');
            lastReq.onsuccess = () => {
              const last = lastReq.result?.value;
              if (last?.trackId && movedIds.has(last.trackId)) {
                metaStore.put({
                  key: 'lastPlayback',
                  value: { ...last, playlistId: targetKey, updatedAt: Date.now() },
                });
              }
            };
          }
          setResult(moved);
        };

        ids.forEach((id) => {
          const req = trackStore.get(id);
          req.onsuccess = () => {
            if (req.result && req.result.playlistId !== targetKey) {
              moved += 1;
              movedIds.add(id);
              trackStore.put({
                ...req.result,
                playlistId: targetKey,
                order: nextOrder,
              });
              nextOrder += 1;
            }
            remaining -= 1;
            if (remaining === 0) {
              finishMetaAndFolder();
            }
          };
        });
      };
    };

    if (targetKey === ROOT_FOLDER_ID) {
      performMove(null);
    } else {
      const plReq = plStore.get(targetKey);
      plReq.onsuccess = () => {
        if (!plReq.result) {
          fail(new Error('移動先フォルダが見つかりませんでした。'));
          return;
        }
        performMove(plReq.result);
      };
    }
  });
}

function purgeMetaReferences(
  metaStore,
  deletedTrackIds,
  deletedFolderIds = null,
  survivingTracksById = null
) {
  if (deletedTrackIds.size > 0) {
    const histReq = metaStore.get('playHistory');
    histReq.onsuccess = () => {
      const history = histReq.result?.value;
      if (Array.isArray(history) && history.some((h) => deletedTrackIds.has(h?.trackId))) {
        metaStore.put({
          key: 'playHistory',
          value: history.filter((h) => !deletedTrackIds.has(h?.trackId)),
        });
      }
    };
  }

  const lastReq = metaStore.get('lastPlayback');
  lastReq.onsuccess = () => {
    const last = lastReq.result?.value;
    if (!last) return;
    const trackDeleted = Boolean(last.trackId && deletedTrackIds.has(last.trackId));
    let folderDeleted = false;
    if (deletedFolderIds && deletedFolderIds.size > 0 && last.playlistId) {
      const basePlId = String(last.playlistId).replace(/^nested:/, '');
      folderDeleted = deletedFolderIds.has(basePlId);
    }
    if (trackDeleted) {
      metaStore.delete('lastPlayback');
      return;
    }
    if (folderDeleted) {
      const surviving = last.trackId && survivingTracksById?.get(last.trackId);
      if (surviving) {
        metaStore.put({
          key: 'lastPlayback',
          value: {
            ...last,
            playlistId: surviving.playlistId || ROOT_FOLDER_ID,
            updatedAt: Date.now(),
          },
        });
      } else {
        metaStore.delete('lastPlayback');
      }
    }
  };
}

/**
 * Delete multiple tracks atomically and clean them from play history and lastPlayback.
 */
export async function deleteTracks(trackIds) {
  const idSet = new Set((trackIds || []).filter(Boolean));
  if (idSet.size === 0) return 0;

  await runTx(['tracks', 'blobs', 'meta'], 'readwrite', (tx) => {
    const trackStore = tx.objectStore('tracks');
    const blobStore = tx.objectStore('blobs');
    const metaStore = tx.objectStore('meta');
    for (const id of idSet) {
      trackStore.delete(id);
      blobStore.delete(id);
    }
    purgeMetaReferences(metaStore, idSet);
  });

  return idSet.size;
}

/**
 * Rename a single track's display title.
 */
export async function renameTrack(trackId, newTitle) {
  const trimmed = (newTitle || '').trim();
  if (!trimmed) return null;
  return updateTrackMeta(trackId, { title: trimmed });
}

/**
 * Delete a folder, all nested subfolders, and all audio tracks/blobs inside them atomically.
 */
export async function deletePlaylistRecursive(playlistId) {
  if (!playlistId || playlistId === ROOT_FOLDER_ID) {
    return {
      deletedFolderIds: new Set(),
      deletedTrackIds: new Set(),
    };
  }

  return runTx(['playlists', 'tracks', 'blobs', 'meta'], 'readwrite', (tx, setResult) => {
    setResult({
      deletedFolderIds: new Set(),
      deletedTrackIds: new Set(),
    });

    const plStore = tx.objectStore('playlists');
    const trackStore = tx.objectStore('tracks');
    const blobStore = tx.objectStore('blobs');
    const metaStore = tx.objectStore('meta');

    let allFolders = null;
    let allTracks = null;

    const tryDelete = () => {
      if (!allFolders || !allTracks) return;
      if (!allFolders.some((f) => f.id === playlistId)) return;

      const folderIds = new Set(collectDescendantFolderIds(allFolders, playlistId));
      const tracksToDelete = allTracks.filter((t) => folderIds.has(t.playlistId));
      const deletedTrackIds = new Set(tracksToDelete.map((t) => t.id));
      const survivingTracksById = new Map();
      for (const track of allTracks) {
        if (!deletedTrackIds.has(track.id)) {
          survivingTracksById.set(track.id, track);
        }
      }

      for (const fid of folderIds) {
        plStore.delete(fid);
      }
      for (const track of tracksToDelete) {
        trackStore.delete(track.id);
        blobStore.delete(track.id);
      }
      purgeMetaReferences(metaStore, deletedTrackIds, folderIds, survivingTracksById);

      setResult({
        deletedFolderIds: folderIds,
        deletedTrackIds,
      });
    };

    const plReq = plStore.getAll();
    plReq.onsuccess = () => {
      allFolders = plReq.result || [];
      tryDelete();
    };
    const trReq = trackStore.getAll();
    trReq.onsuccess = () => {
      allTracks = trReq.result || [];
      tryDelete();
    };
  });
}

// Keep alias for compatibility
export const deletePlaylist = deletePlaylistRecursive;

// --- Tracks & Audio Blobs ---

export async function listAllTracks() {
  return withDbRetry((db) => {
    const tx = db.transaction('tracks', 'readonly');
    return reqToPromise(tx.objectStore('tracks').getAll());
  });
}

export async function listTracksByPlaylist(playlistId) {
  const key = playlistId || ROOT_FOLDER_ID;
  const tracks = await withDbRetry((db) => {
    const tx = db.transaction('tracks', 'readonly');
    const index = tx.objectStore('tracks').index('playlistId');
    return reqToPromise(index.getAll(key));
  });
  return tracks.sort((a, b) => {
    if (a.order !== b.order) return a.order - b.order;
    return compareNatural(a.title, b.title);
  });
}

/**
 * Collect tracks in a folder and all its descendant subfolders in tree natural order.
 */
export async function listTracksRecursive(folderId) {
  const [allFolders, allTracks] = await Promise.all([listPlaylists(), listAllTracks()]);
  const byFolder = new Map();
  for (const t of allTracks) {
    const list = byFolder.get(t.playlistId) || [];
    list.push(t);
    byFolder.set(t.playlistId, list);
  }
  for (const list of byFolder.values()) {
    list.sort((a, b) => {
      if (a.order !== b.order) return a.order - b.order;
      return compareNatural(a.title, b.title);
    });
  }

  const ordered = [];
  const visited = new Set();
  const visit = (fid) => {
    if (visited.has(fid)) return;
    visited.add(fid);
    const direct = byFolder.get(fid) || [];
    ordered.push(...direct);
    const parentMatch = fid === ROOT_FOLDER_ID ? null : fid;
    const children = allFolders
      .filter((f) => (f.parentId ?? null) === parentMatch)
      .sort((a, b) => compareNatural(a.name, b.name));
    for (const child of children) {
      visit(child.id);
    }
  };

  visit(folderId || ROOT_FOLDER_ID);
  return ordered;
}

export async function getTrack(trackId) {
  return withDbRetry((db) => {
    const tx = db.transaction('tracks', 'readonly');
    return reqToPromise(tx.objectStore('tracks').get(trackId));
  });
}

export async function getAudioBlobRecord(trackId) {
  return withDbRetry((db) => {
    const tx = db.transaction('blobs', 'readonly');
    return reqToPromise(tx.objectStore('blobs').get(trackId));
  });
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
  const targetPlaylistId = playlistId || ROOT_FOLDER_ID;
  const id = generateId('trk');
  const typedBlob = blob.type === mimeType ? blob : blob.slice(0, blob.size, mimeType);
  const track = {
    id,
    playlistId: targetPlaylistId,
    title,
    fileName,
    mimeType,
    size: typedBlob.size,
    duration,
    position: 0,
    order,
    addedAt: Date.now(),
  };

  await runTx(['tracks', 'blobs', 'playlists'], 'readwrite', (tx, _setResult, fail) => {
    const writeTrackAndBlob = () => {
      tx.objectStore('tracks').put(track);
      tx.objectStore('blobs').put({
        id,
        blob: typedBlob,
        mimeType,
        size: typedBlob.size,
      });
    };

    if (targetPlaylistId === ROOT_FOLDER_ID) {
      writeTrackAndBlob();
      return;
    }

    const plStore = tx.objectStore('playlists');
    const plReq = plStore.get(targetPlaylistId);
    plReq.onsuccess = () => {
      if (!plReq.result) {
        fail(new Error('保存先フォルダが見つかりませんでした。'));
        return;
      }
      writeTrackAndBlob();
      plStore.put({ ...plReq.result, updatedAt: Date.now() });
    };
  });

  return track;
}

export async function updateTrackMeta(trackId, patch) {
  return runTx('tracks', 'readwrite', (tx, setResult) => {
    setResult(null);
    const store = tx.objectStore('tracks');
    const req = store.get(trackId);
    req.onsuccess = () => {
      if (!req.result) return;
      const updated = { ...req.result, ...patch };
      store.put(updated);
      setResult(updated);
    };
  });
}

export async function deleteTrack(trackId) {
  if (!trackId) return;
  await deleteTracks([trackId]);
}

// --- Favorites & Playback History (up to 5 recent tracks) ---

export async function toggleTrackFavorite(trackId) {
  return runTx('tracks', 'readwrite', (tx, setResult) => {
    setResult(null);
    const store = tx.objectStore('tracks');
    const req = store.get(trackId);
    req.onsuccess = () => {
      if (!req.result) return;
      const nextFav = !req.result.favorite;
      const updated = {
        ...req.result,
        favorite: nextFav,
        favoritedAt: nextFav ? Date.now() : null,
      };
      store.put(updated);
      setResult(updated);
    };
  });
}

export async function listFavoriteTracks() {
  const all = await listAllTracks();
  return all
    .filter((t) => Boolean(t.favorite))
    .sort((a, b) => (b.favoritedAt || 0) - (a.favoritedAt || 0));
}

export async function recordPlayHistory(trackId, limit = MAX_HISTORY_ITEMS) {
  if (!trackId) return [];
  return runTx('meta', 'readwrite', (tx, setResult) => {
    const store = tx.objectStore('meta');
    const req = store.get('playHistory');
    req.onsuccess = () => {
      const current = Array.isArray(req.result?.value) ? req.result.value : [];
      const next = pushHistoryEntry(current, trackId, Date.now(), limit);
      store.put({ key: 'playHistory', value: next });
      setResult(next);
    };
  });
}

export async function listPlayHistory(limit = MAX_HISTORY_ITEMS) {
  const [rawHistory, allTracks] = await Promise.all([
    getMeta('playHistory', []),
    listAllTracks(),
  ]);
  if (!Array.isArray(rawHistory) || rawHistory.length === 0) return [];
  const trackMap = new Map(allTracks.map((t) => [t.id, t]));
  const result = [];
  for (const entry of rawHistory) {
    if (!entry?.trackId) continue;
    const track = trackMap.get(entry.trackId);
    if (track) {
      result.push({ track, playedAt: entry.playedAt || 0 });
      if (result.length >= limit) break;
    }
  }
  return result;
}

export async function clearPlayHistory() {
  await setMeta('playHistory', []);
}

export async function reorderTracks(playlistId, orderedTrackIds) {
  const targetPlaylistId = playlistId || ROOT_FOLDER_ID;
  await runTx('tracks', 'readwrite', (tx) => {
    const store = tx.objectStore('tracks');
    orderedTrackIds.forEach((id, idx) => {
      const req = store.get(id);
      req.onsuccess = () => {
        if (req.result && req.result.playlistId === targetPlaylistId) {
          store.put({ ...req.result, order: idx });
        }
      };
    });
  });
}

export async function sortPlaylistTracksByName(playlistId) {
  const targetPlaylistId = playlistId || ROOT_FOLDER_ID;
  const tracks = await listTracksByPlaylist(targetPlaylistId);
  const sorted = [...tracks].sort((a, b) => compareNatural(a.title, b.title));
  await reorderTracks(
    targetPlaylistId,
    sorted.map((t) => t.id)
  );
  return sorted;
}

export async function closeDatabase() {
  const pending = dbPromise;
  dbPromise = null;
  if (!pending) return;
  try {
    const db = await pending;
    db?.close?.();
  } catch {
    // ignore
  }
}

export async function clearAllData() {
  await runTx(['playlists', 'tracks', 'blobs', 'meta'], 'readwrite', (tx) => {
    tx.objectStore('playlists').clear();
    tx.objectStore('tracks').clear();
    tx.objectStore('blobs').clear();
    tx.objectStore('meta').clear();
  });
}

async function notifySwPrepareUninstall() {
  if (
    typeof navigator === 'undefined' ||
    !('serviceWorker' in navigator) ||
    !navigator.serviceWorker.controller
  ) {
    return;
  }
  try {
    const controller = navigator.serviceWorker.controller;
    if (typeof MessageChannel === 'function') {
      await new Promise((resolve) => {
        const channel = new MessageChannel();
        const finish = () => {
          clearTimeout(timer);
          try {
            channel.port1.close();
            channel.port2.close();
          } catch {
            // ignore
          }
          resolve();
        };
        const timer = setTimeout(finish, 400);
        channel.port1.onmessage = finish;
        try {
          controller.postMessage({ type: 'EP_PREPARE_UNINSTALL' }, [channel.port2]);
        } catch {
          finish();
        }
      });
    } else {
      controller.postMessage({ type: 'EP_PREPARE_UNINSTALL' });
    }
  } catch {
    // ignore SW messaging errors
  }
}

function deleteDatabaseBestEffort() {
  if (typeof indexedDB === 'undefined' || typeof indexedDB.deleteDatabase !== 'function') {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, 1500);
    try {
      const req = indexedDB.deleteDatabase(DB_NAME);
      req.onsuccess = done;
      req.onerror = done;
      // Do not resolve immediately on onblocked: allow other connections to close via onversionchange
      // and finish via onsuccess (or fall back to the 1500ms timeout).
    } catch {
      done();
    }
  });
}

/**
 * Full uninstall cleanup: stops SW caching/DB handle, unregisters Service Workers,
 * clears all Cache Storage entries, clears stores, and deletes the IndexedDB database.
 */
export async function clearAllDataAndCaches() {
  await notifySwPrepareUninstall();

  if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
    try {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map((r) => r.unregister()));
    } catch {
      // ignore SW errors
    }
  }

  if (typeof caches !== 'undefined' && typeof caches.keys === 'function') {
    try {
      const keys = await caches.keys();
      await Promise.all(keys.map((k) => caches.delete(k)));
    } catch {
      // ignore cache API errors
    }
  }

  try {
    await clearAllData();
  } catch {
    // proceed to close & delete even if clear failed
  }
  await closeDatabase();
  await deleteDatabaseBestEffort();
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
      // ignore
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
