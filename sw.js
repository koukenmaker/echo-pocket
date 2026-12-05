/* EchoPocket Service Worker (classic SW for maximum iOS Safari compatibility)
 *
 * Responsibilities:
 * 1. Cache the App Shell for instant offline startup on iPhone PWA.
 * 2. Intercept ./__offline_audio__/<trackId>.<ext> requests, read the stored
 *    audio Blob from IndexedDB, and serve full (200) or byte-range (206)
 *    responses so iOS AVFoundation seeking, 5-second skip, and duration work reliably.
 */

const APP_CACHE = 'echo-pocket-shell-v11';
const DB_NAME = 'echo-pocket-db';
const DB_VERSION = 1;

const SHELL_ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './styles/main.css?v=11',
  './src/utils.js',
  './src/range.js',
  './src/zip.js',
  './src/db.js',
  './src/demo-audio.js',
  './src/player.js',
  './src/app.js?v=11',
  './icons/apple-touch-icon.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(APP_CACHE)
      .then((cache) =>
        cache.addAll(SHELL_ASSETS.map((url) => new Request(url, { cache: 'reload' })))
      )
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== APP_CACHE).map((k) => caches.delete(k)))
      )
      .then(() => self.clients.claim())
  );
});

// --- IndexedDB access for offline audio streaming ---

let swDbPromise = null;

function isStaleSwDbError(err) {
  const name = err?.name || '';
  const msg = String(err?.message || '');
  return (
    name === 'InvalidStateError' ||
    name === 'UnknownError' ||
    /closing|closed|connection|lost|terminated/i.test(msg)
  );
}

function openSwDb() {
  if (swDbPromise) return swDbPromise;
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
        const s = db.createObjectStore('tracks', { keyPath: 'id' });
        s.createIndex('playlistId', 'playlistId', { unique: false });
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
        if (swDbPromise === promise) swDbPromise = null;
      };
      db.onclose = () => {
        if (swDbPromise === promise) swDbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      if (swDbPromise === promise) swDbPromise = null;
      reject(req.error);
    };
    req.onblocked = () => {
      if (swDbPromise === promise) swDbPromise = null;
      reject(new Error('Service Worker IndexedDB open blocked'));
    };
  });
  if (!settledSyncError) {
    swDbPromise = promise;
  }
  return promise;
}

async function readAudioRecord(trackId) {
  const attempt = (db) =>
    new Promise((resolve, reject) => {
      const tx = db.transaction('blobs', 'readonly');
      let settled = false;
      let lastErr = null;
      const doneResolve = (val) => {
        if (settled) return;
        settled = true;
        resolve(val);
      };
      const doneReject = (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      };
      const req = tx.objectStore('blobs').get(trackId);
      req.onsuccess = () => doneResolve(req.result || null);
      req.onerror = () => {
        lastErr = req.error;
      };
      tx.onabort = () => doneReject(tx.error || lastErr || new Error('SW DB transaction aborted'));
      tx.onerror = (event) => {
        const err = event?.target?.error || tx.error;
        if (err) lastErr = err;
      };
    });

  let openedPromise = null;
  let openedDb = null;
  try {
    openedPromise = openSwDb();
    openedDb = await openedPromise;
    return await attempt(openedDb);
  } catch (err) {
    if (!isStaleSwDbError(err)) throw err;
    if (openedDb) {
      try {
        openedDb.close();
      } catch {
        // ignore
      }
    }
    if (swDbPromise === openedPromise) {
      swDbPromise = null;
    }
    const freshDb = await openSwDb();
    return attempt(freshDb);
  }
}

function extractTrackId(pathname) {
  const marker = '/__offline_audio__/';
  const idx = pathname.indexOf(marker);
  if (idx === -1) return null;
  let segment = pathname.slice(idx + marker.length);
  if (!segment || segment.includes('/')) return null;
  try {
    segment = decodeURIComponent(segment);
  } catch {
    return null;
  }
  const dotIdx = segment.lastIndexOf('.');
  if (dotIdx > 0) {
    segment = segment.slice(0, dotIdx);
  }
  return segment || null;
}

function parseByteRange(rangeHeader, totalSize) {
  if (!Number.isFinite(totalSize) || totalSize < 0) {
    return { type: 'unsatisfiable', total: 0 };
  }
  if (!rangeHeader) {
    return { type: 'full' };
  }
  const trimmed = rangeHeader.trim();
  if (!trimmed.toLowerCase().startsWith('bytes=')) {
    return { type: 'unsatisfiable', total: totalSize };
  }
  const firstRange = trimmed.slice(6).split(',')[0].trim();
  const match = /^(\d*)-(\d*)$/.exec(firstRange);
  if (!match) {
    return { type: 'unsatisfiable', total: totalSize };
  }
  const startStr = match[1];
  const endStr = match[2];
  if ((startStr === '' && endStr === '') || totalSize === 0) {
    return { type: 'unsatisfiable', total: totalSize };
  }

  let start;
  let end;
  if (startStr === '') {
    const suffix = Number.parseInt(endStr, 10);
    if (!Number.isFinite(suffix) || suffix <= 0) {
      return { type: 'unsatisfiable', total: totalSize };
    }
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    start = Number.parseInt(startStr, 10);
    if (!Number.isFinite(start) || start < 0 || start >= totalSize) {
      return { type: 'unsatisfiable', total: totalSize };
    }
    if (endStr === '') {
      end = totalSize - 1;
    } else {
      end = Number.parseInt(endStr, 10);
      if (!Number.isFinite(end) || end < start) {
        return { type: 'unsatisfiable', total: totalSize };
      }
      end = Math.min(end, totalSize - 1);
    }
  }

  return {
    type: 'partial',
    start,
    end,
    length: end - start + 1,
    total: totalSize,
  };
}

let swUninstalling = false;

self.addEventListener('message', (event) => {
  if (event.data?.type === 'EP_PREPARE_UNINSTALL') {
    swUninstalling = true;
    const pending = swDbPromise;
    swDbPromise = null;
    const closeTask = (
      pending ? pending.then((db) => db.close()).catch(() => {}) : Promise.resolve()
    ).finally(() => {
      event.ports?.[0]?.postMessage({ ok: true });
    });
    if (typeof event.waitUntil === 'function') {
      event.waitUntil(closeTask);
    }
  }
});

function sanitizeAudioMimeType(raw) {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^audio\/[a-z0-9.+-]+$/i.test(trimmed)) {
      return trimmed;
    }
  }
  return 'audio/mpeg';
}

async function handleOfflineAudioRequest(request, trackId) {
  if (swUninstalling) {
    return new Response('Service unavailable', { status: 503 });
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method Not Allowed', {
      status: 405,
      headers: { Allow: 'GET, HEAD' },
    });
  }
  try {
    const record = await readAudioRecord(trackId);
    if (!record || !record.blob) {
      return new Response('Audio not found', { status: 404 });
    }

    const blob = record.blob;
    const total = blob.size;
    const mimeType = sanitizeAudioMimeType(record.mimeType || blob.type);
    const rangeHeader = request.headers.get('Range');
    const parsed = parseByteRange(rangeHeader, total);

    if (parsed.type === 'unsatisfiable') {
      return new Response(null, {
        status: 416,
        headers: {
          'Content-Range': `bytes */${total}`,
          'Accept-Ranges': 'bytes',
        },
      });
    }

    if (parsed.type === 'partial') {
      const headers = {
        'Content-Type': mimeType,
        'Content-Length': String(parsed.length),
        'Content-Range': `bytes ${parsed.start}-${parsed.end}/${total}`,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
      };
      if (request.method === 'HEAD') {
        return new Response(null, { status: 206, headers });
      }
      const chunk = blob.slice(parsed.start, parsed.end + 1, mimeType);
      return new Response(chunk, { status: 206, headers });
    }

    const headers = {
      'Content-Type': mimeType,
      'Content-Length': String(total),
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
    };
    if (request.method === 'HEAD') {
      return new Response(null, { status: 200, headers });
    }
    return new Response(blob, { status: 200, headers });
  } catch (err) {
    return new Response(`Offline audio error: ${err?.message || 'unknown'}`, {
      status: 500,
    });
  }
}

async function matchOfflineFallback(request) {
  const exact = await caches.match(request);
  if (exact) return exact;
  const loose = await caches.match(request, { ignoreSearch: true });
  if (loose) return loose;
  if (request.mode === 'navigate') {
    const shell = await caches.match('./index.html');
    if (shell) return shell;
  }
  return new Response('Offline', {
    status: 503,
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
}

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) {
    return;
  }

  const trackId = extractTrackId(url.pathname);
  if (trackId) {
    event.respondWith(handleOfflineAudioRequest(event.request, trackId));
    return;
  }

  if (event.request.method !== 'GET') {
    return;
  }

  // App shell: network-first with HTTP cache revalidation (cache: 'no-cache')
  // so GitHub Pages' 10-minute max-age never serves mismatched HTML + JS on iPhone,
  // with instant offline cache fallback when offline or in airplane mode
  const networkReq = new Request(event.request.url, {
    cache: 'no-cache',
    credentials: 'same-origin',
  });
  event.respondWith(
    fetch(networkReq)
      .then((resp) => {
        if (resp && resp.status >= 500) {
          return matchOfflineFallback(event.request).then((fallback) =>
            fallback.status === 503 ? resp : fallback
          );
        }
        if (!swUninstalling && resp && resp.status === 200 && resp.type === 'basic') {
          const copy = resp.clone();
          const cacheWrite = caches
            .open(APP_CACHE)
            .then((cache) => cache.put(event.request.url, copy))
            .catch(() => {});
          if (typeof event.waitUntil === 'function') {
            event.waitUntil(cacheWrite);
          }
        }
        return resp;
      })
      .catch(() => matchOfflineFallback(event.request))
  );
});
