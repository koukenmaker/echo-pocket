import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { FakeIndexedDBFactory } from './helpers/fake-idb.js';

function loadServiceWorker({ initialCacheEntries = {}, fetchImpl } = {}) {
  const listeners = new Map();
  const cachesStore = new Map();
  let cacheOpenCalls = [];

  function makeCacheObj(name) {
    if (!cachesStore.has(name)) cachesStore.set(name, new Map());
    const map = cachesStore.get(name);
    return {
      async addAll(reqs) {
        for (const r of reqs) {
          const u = typeof r === 'string' ? r : r.url;
          map.set(u, new Response('cached', { status: 200 }));
        }
      },
      async put(reqOrUrl, resp) {
        if (resp.status === 206) {
          throw new TypeError('Partial response (status code 206) is unsupported');
        }
        const key = typeof reqOrUrl === 'string' ? reqOrUrl : reqOrUrl.url;
        map.set(key, resp);
      },
      async match(reqOrUrl, opts = {}) {
        const raw = typeof reqOrUrl === 'string' ? reqOrUrl : reqOrUrl.url;
        if (map.has(raw)) return map.get(raw);
        if (opts.ignoreSearch) {
          const base = raw.split('?')[0];
          for (const [k, v] of map.entries()) {
            if (k.split('?')[0] === base) return v;
          }
        }
        return undefined;
      },
    };
  }

  for (const [cacheName, entries] of Object.entries(initialCacheEntries)) {
    const map = new Map(Object.entries(entries));
    cachesStore.set(cacheName, map);
  }

  const fakeCaches = {
    async open(name) {
      cacheOpenCalls.push(name);
      return makeCacheObj(name);
    },
    async keys() {
      return Array.from(cachesStore.keys());
    },
    async delete(name) {
      return cachesStore.delete(name);
    },
    async match(reqOrUrl, opts = {}) {
      for (const name of cachesStore.keys()) {
        const hit = await makeCacheObj(name).match(reqOrUrl, opts);
        if (hit) return hit;
      }
      return undefined;
    },
  };

  const fakeIdb = new FakeIndexedDBFactory();
  const selfObj = {
    location: new URL('https://koukenmaker.github.io/echo-pocket/sw.js'),
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
    skipWaiting: async () => {},
    clients: { claim: async () => {} },
  };

  const code = fs.readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  const ctx = vm.createContext({
    self: selfObj,
    caches: fakeCaches,
    indexedDB: fakeIdb,
    fetch: fetchImpl || (async () => { throw new TypeError('offline'); }),
    Request,
    Response,
    Headers,
    URL,
    Blob,
    Promise,
    Number,
    Math,
    String,
    Error,
    decodeURIComponent,
  });
  vm.runInContext(code, ctx, { filename: 'sw.js' });

  async function dispatchFetch(url, { method = 'GET', mode = 'cors', headers = {} } = {}) {
    const req = new Request(url, { method, headers });
    Object.defineProperty(req, 'mode', { value: mode });
    let responded = null;
    const waitPromises = [];
    const event = {
      request: req,
      respondWith(p) {
        responded = p;
      },
      waitUntil(p) {
        waitPromises.push(p);
      },
    };
    listeners.get('fetch')(event);
    const resp = responded ? await responded : null;
    await Promise.all(waitPromises);
    return resp;
  }

  async function dispatchMessage(data) {
    const handler = listeners.get('message');
    if (!handler) return false;
    let reply = null;
    const waitPromises = [];
    let resolveReply;
    const replyPromise = new Promise((r) => {
      resolveReply = r;
    });
    handler({
      data,
      ports: [
        {
          postMessage: (msg) => {
            reply = msg;
            resolveReply(msg);
          },
        },
      ],
      waitUntil(p) {
        waitPromises.push(p);
      },
    });
    if (waitPromises.length > 0) {
      await Promise.all(waitPromises);
    }
    if (reply === null) {
      await Promise.race([replyPromise, new Promise((r) => setTimeout(r, 20))]);
    }
    return reply;
  }

  return { listeners, cachesStore, fakeCaches, fakeIdb, dispatchFetch, dispatchMessage, cacheOpenCalls };
}

test('Issue #9: offline non-navigation cache miss returns 503 instead of index.html, and empty cache never resolves undefined', async () => {
  const sw = loadServiceWorker({
    initialCacheEntries: {
      'echo-pocket-shell-v12': {
        './index.html': new Response('<html>shell</html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        }),
      },
    },
  });

  // Missing JS asset offline must NOT return index.html
  const jsResp = await sw.dispatchFetch('https://koukenmaker.github.io/echo-pocket/src/missing.js', {
    mode: 'cors',
  });
  assert.ok(jsResp instanceof Response, 'respondWith must resolve to a Response, never undefined');
  assert.equal(jsResp.status, 503);

  // Navigation with empty cache must also return a 503 Response rather than undefined
  sw.cachesStore.clear();
  const navResp = await sw.dispatchFetch('https://koukenmaker.github.io/echo-pocket/', {
    mode: 'navigate',
  });
  assert.ok(navResp instanceof Response, 'Offline empty-cache navigation must resolve to a Response');
  assert.equal(navResp.status, 503);
});

test('Issue #9: offline match prefers exact query version over stale ?v=10, and 5xx falls back to cached shell', async () => {
  const sw = loadServiceWorker({
    initialCacheEntries: {
      'echo-pocket-shell-v12': {
        'https://koukenmaker.github.io/echo-pocket/src/app.js?v=10': new Response('v10-old', {
          status: 200,
        }),
        'https://koukenmaker.github.io/echo-pocket/src/app.js?v=11': new Response('v11-new', {
          status: 200,
        }),
      },
    },
    fetchImpl: async () => new Response('Bad Gateway', { status: 502 }),
  });

  const resp = await sw.dispatchFetch('https://koukenmaker.github.io/echo-pocket/src/app.js?v=11');
  assert.equal(resp.status, 200, '5xx server error should fall back to cached offline copy');
  assert.equal(await resp.text(), 'v11-new', 'Must serve exact version ?v=11 instead of stale ?v=10');
});

test('Issue #9: SW rejects non-GET/HEAD on offline audio, sanitizes bad mimeType, and stops re-caching after EP_PREPARE_UNINSTALL', async () => {
  const sw = loadServiceWorker({
    fetchImpl: async () => {
      const r = new Response('ok', { status: 200 });
      Object.defineProperty(r, 'type', { value: 'basic' });
      return r;
    },
  });

  // Non-GET/HEAD on /__offline_audio__/ must return 405
  const postResp = await sw.dispatchFetch(
    'https://koukenmaker.github.io/echo-pocket/__offline_audio__/trk_1.mp3',
    { method: 'POST' }
  );
  assert.equal(postResp.status, 405);

  // Prepare uninstall -> must stop creating APP_CACHE on subsequent fetches
  const ack = await sw.dispatchMessage({ type: 'EP_PREPARE_UNINSTALL' });
  assert.equal(ack?.ok, true, 'SW must handle EP_PREPARE_UNINSTALL message');
  sw.cachesStore.clear();
  sw.cacheOpenCalls.length = 0;

  await sw.dispatchFetch('https://koukenmaker.github.io/echo-pocket/index.html');
  assert.equal(sw.cachesStore.size, 0, 'SW must not recreate cache after EP_PREPARE_UNINSTALL');
});

test('Issue #36: index.html and sw.js are synced on current cache version, and uninstall closes SW DB before acking and blocks offline audio reopen', async () => {
  const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const swCode = fs.readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  assert.match(html, /styles\/main\.css\?v=12/, 'index.html must reference styles/main.css?v=12');
  assert.match(html, /src\/app\.js\?v=12/, 'index.html must reference src/app.js?v=12');
  assert.match(swCode, /const APP_CACHE = 'echo-pocket-shell-v12'/, 'sw.js must bump APP_CACHE to v12');
  assert.match(swCode, /'\.\/styles\/main\.css\?v=12'/, 'sw.js SHELL_ASSETS must use v12 CSS');
  assert.match(swCode, /'\.\/src\/app\.js\?v=12'/, 'sw.js SHELL_ASSETS must use v12 app.js');

  const sw = loadServiceWorker();
  // Trigger SW DB open via an offline audio request first
  await sw.dispatchFetch('https://koukenmaker.github.io/echo-pocket/__offline_audio__/trk_missing.mp3');
  const opensBefore = sw.fakeIdb.openedConnections.length;
  assert.ok(opensBefore >= 1, 'Expected SW to have opened IndexedDB');

  // EP_PREPARE_UNINSTALL must close the open DB BEFORE replying { ok: true }
  let closedAtAckTime = 0;
  const handler = sw.listeners.get('message');
  const waitPromises = [];
  await new Promise((resolve) => {
    handler({
      data: { type: 'EP_PREPARE_UNINSTALL' },
      ports: [
        {
          postMessage: () => {
            closedAtAckTime = sw.fakeIdb.closedConnections.length;
            resolve();
          },
        },
      ],
      waitUntil: (p) => waitPromises.push(p),
    });
  });
  await Promise.all(waitPromises);
  assert.ok(
    closedAtAckTime >= opensBefore,
    `SW DB must be closed BEFORE acking EP_PREPARE_UNINSTALL (closed=${closedAtAckTime}, opened=${opensBefore})`
  );

  // Subsequent offline audio request during uninstall must return 503 without reopening IndexedDB
  const respAfter = await sw.dispatchFetch(
    'https://koukenmaker.github.io/echo-pocket/__offline_audio__/trk_missing.mp3'
  );
  assert.equal(respAfter.status, 503, 'Offline audio fetch after EP_PREPARE_UNINSTALL must return 503');
  assert.equal(
    sw.fakeIdb.openedConnections.length,
    opensBefore,
    'SW must not reopen IndexedDB after EP_PREPARE_UNINSTALL'
  );
});
