import test from 'node:test';
import assert from 'node:assert/strict';
import { installFakeIndexedDB, makeDomError } from './helpers/fake-idb.js';

// Note: src/db.js caches `dbPromise` at module scope, so we import it once and
// trigger connection reset via `onclose` / fresh DB instances between tests.
let fakeIdb = installFakeIndexedDB();
const db = await import('../src/db.js');

async function resetDbForTest() {
  // Force existing cached connection (if any) to close so openDatabase opens against the new factory
  for (const conn of fakeIdb.openedConnections) {
    conn.onclose?.();
    conn.close();
  }
  fakeIdb = installFakeIndexedDB();
}

test('Issue #1: runTx preserves QuotaExceededError instead of swallowing it when tx.error is null in tx.onerror', async () => {
  await resetDbForTest();
  await db.createPlaylist('Folder A');

  fakeIdb.hooks.onRequest = ({ op, store }) => {
    if (op === 'put' && store === 'blobs') {
      throw makeDomError('QuotaExceededError', 'The quota has been exceeded.');
    }
  };

  await assert.rejects(
    () =>
      db.addTrackWithBlob({
        playlistId: db.ROOT_FOLDER_ID,
        title: 'Big Audio',
        fileName: 'big.mp3',
        mimeType: 'audio/mpeg',
        blob: new Blob(['1234'], { type: 'audio/mpeg' }),
      }),
    (err) => {
      assert.equal(err.name, 'QuotaExceededError');
      return true;
    }
  );
});

test('Issue #1: withDbRetry closes stale connection before reopening and retries cleanly on request-level InvalidStateError', async () => {
  await resetDbForTest();
  const folder = await db.createPlaylist('Retry Folder');
  const firstConn = fakeIdb.openedConnections[0];

  let failOnce = true;
  fakeIdb.hooks.onRequest = ({ op, store }) => {
    if (failOnce && op === 'put' && store === 'playlists') {
      failOnce = false;
      throw makeDomError('InvalidStateError', 'The database connection is closing.');
    }
  };

  const renamed = await db.renamePlaylist(folder.id, 'Renamed Folder');
  assert.equal(renamed?.name, 'Renamed Folder');
  assert.equal(firstConn._closed, true, 'Stale DB connection should be closed before reopening');
  assert.equal(fakeIdb.openedConnections.length, 2);
});

test('Issue #1: moveTracks does not double-count movedCount or shift nextOrder on retry', async () => {
  await resetDbForTest();
  const srcFolder = await db.createPlaylist('Source');
  const dstFolder = await db.createPlaylist('Dest');
  const t1 = await db.addTrackWithBlob({
    playlistId: srcFolder.id,
    title: 'Track 1',
    fileName: '1.mp3',
    mimeType: 'audio/mpeg',
    blob: new Blob(['a'], { type: 'audio/mpeg' }),
    order: 0,
  });
  const t2 = await db.addTrackWithBlob({
    playlistId: srcFolder.id,
    title: 'Track 2',
    fileName: '2.mp3',
    mimeType: 'audio/mpeg',
    blob: new Blob(['b'], { type: 'audio/mpeg' }),
    order: 1,
  });

  let abortOnce = true;
  fakeIdb.hooks.onCommit = ({ tx }) => {
    if (abortOnce && tx.mode === 'readwrite' && tx.storeNames.includes('tracks')) {
      abortOnce = false;
      throw makeDomError('InvalidStateError', 'Connection terminated during commit');
    }
  };

  const movedCount = await db.moveTracks([t1.id, t2.id], dstFolder.id);
  assert.equal(movedCount, 2, 'movedCount must not accumulate across retries');

  const dstTracks = await db.listTracksByPlaylist(dstFolder.id);
  assert.deepEqual(
    dstTracks.map((t) => t.order),
    [0, 1],
    'track orders must start cleanly at 0 without retry drift'
  );
});

test('Issue #1: openDatabase recovers after synchronous indexedDB.open throw and rejects on onblocked', { timeout: 1000 }, async () => {
  await resetDbForTest();

  // 1. Synchronous throw on open should NOT poison cached dbPromise forever
  let throwSyncOnce = true;
  fakeIdb.hooks.onOpenSync = () => {
    if (throwSyncOnce) {
      throwSyncOnce = false;
      throw makeDomError('SecurityError', 'IndexedDB temporarily unavailable');
    }
  };
  await assert.rejects(() => db.openDatabase(), { name: 'SecurityError' });
  const recovered = await db.openDatabase();
  assert.ok(recovered, 'openDatabase should recover after a sync open throw');

  // 2. onblocked should reject cleanly instead of hanging forever
  await resetDbForTest();
  fakeIdb.hooks.onOpenAsync = ({ req }) => {
    req.onblocked?.({ target: req });
    return 'handled';
  };
  await assert.rejects(() => db.openDatabase(), /他の画面|ブロック|blocked/i);
});

test('Issue #2: deletePlaylistRecursive cleans playHistory and lastPlayback atomically in one transaction', async () => {
  await resetDbForTest();
  const fDel = await db.createPlaylist('To Delete');
  const fSub = await db.createPlaylist('Subfolder', fDel.id);
  const fKeep = await db.createPlaylist('Keep');

  const d1 = await db.addTrackWithBlob({
    playlistId: fDel.id,
    title: 'Del 1',
    fileName: 'd1.mp3',
    mimeType: 'audio/mpeg',
    blob: new Blob(['d1'], { type: 'audio/mpeg' }),
  });
  const d2 = await db.addTrackWithBlob({
    playlistId: fSub.id,
    title: 'Del 2',
    fileName: 'd2.mp3',
    mimeType: 'audio/mpeg',
    blob: new Blob(['d2'], { type: 'audio/mpeg' }),
  });
  const k1 = await db.addTrackWithBlob({
    playlistId: fKeep.id,
    title: 'Keep 1',
    fileName: 'k1.mp3',
    mimeType: 'audio/mpeg',
    blob: new Blob(['k1'], { type: 'audio/mpeg' }),
  });
  const k2 = await db.addTrackWithBlob({
    playlistId: fKeep.id,
    title: 'Keep 2',
    fileName: 'k2.mp3',
    mimeType: 'audio/mpeg',
    blob: new Blob(['k2'], { type: 'audio/mpeg' }),
  });
  const k3 = await db.addTrackWithBlob({
    playlistId: fKeep.id,
    title: 'Keep 3',
    fileName: 'k3.mp3',
    mimeType: 'audio/mpeg',
    blob: new Blob(['k3'], { type: 'audio/mpeg' }),
  });

  // Record 5 items in playHistory: [d2, d1, k2, k1] plus lastPlayback pointing to d2
  await db.recordPlayHistory(k1.id);
  await db.recordPlayHistory(k2.id);
  await db.recordPlayHistory(d1.id);
  await db.recordPlayHistory(d2.id);
  await db.saveLastPlayback({ playlistId: fSub.id, trackId: d2.id, position: 42 });

  const txLog = [];
  fakeIdb.hooks.onTransaction = ({ storeNames, mode }) => {
    txLog.push({ storeNames, mode });
  };

  const res = await db.deletePlaylistRecursive(fDel.id);
  fakeIdb.hooks.onTransaction = null;

  assert.equal(txLog.length, 1, 'deletePlaylistRecursive must run in a single atomic transaction');
  assert.equal(txLog[0].mode, 'readwrite');
  assert.equal(res.deletedFolderIds.has(fDel.id), true);
  assert.equal(res.deletedFolderIds.has(fSub.id), true);
  assert.equal(res.deletedTrackIds.has(d1.id), true);
  assert.equal(res.deletedTrackIds.has(d2.id), true);

  // playHistory must have deleted tombstones removed so new plays do not evict valid tracks
  const rawHistory = await db.getMeta('playHistory', []);
  assert.deepEqual(
    rawHistory.map((h) => h.trackId),
    [k2.id, k1.id],
    'deleted folder tracks must be purged from meta.playHistory'
  );
  await db.recordPlayHistory(k3.id);
  const visibleHistory = await db.listPlayHistory();
  assert.deepEqual(
    visibleHistory.map((h) => h.track.id),
    [k3.id, k2.id, k1.id]
  );

  // lastPlayback referencing deleted track must be cleared
  assert.equal(await db.getLastPlayback(), null);
});

test('Issue #2: deletePlaylistRecursive refuses null or ROOT_FOLDER_ID without wiping library', async () => {
  await resetDbForTest();
  const folder = await db.createPlaylist('Important Book');
  const rootTrack = await db.addTrackWithBlob({
    playlistId: db.ROOT_FOLDER_ID,
    title: 'Root Track',
    fileName: 'root.mp3',
    mimeType: 'audio/mpeg',
    blob: new Blob(['r'], { type: 'audio/mpeg' }),
  });

  const nullRes = await db.deletePlaylistRecursive(null);
  const rootRes = await db.deletePlaylistRecursive(db.ROOT_FOLDER_ID);

  assert.equal(nullRes.deletedFolderIds.size, 0);
  assert.equal(rootRes.deletedTrackIds.size, 0);
  assert.equal((await db.listPlaylists()).length, 1);
  assert.equal((await db.listPlaylists())[0].id, folder.id);
  assert.ok(await db.getTrack(rootTrack.id));
});

test('Issue #2: deleteTrack and deleteTracks atomically clean playHistory and lastPlayback', async () => {
  await resetDbForTest();
  const t1 = await db.addTrackWithBlob({
    playlistId: db.ROOT_FOLDER_ID,
    title: 'T1',
    fileName: '1.mp3',
    mimeType: 'audio/mpeg',
    blob: new Blob(['1'], { type: 'audio/mpeg' }),
  });
  const t2 = await db.addTrackWithBlob({
    playlistId: db.ROOT_FOLDER_ID,
    title: 'T2',
    fileName: '2.mp3',
    mimeType: 'audio/mpeg',
    blob: new Blob(['2'], { type: 'audio/mpeg' }),
  });
  await db.recordPlayHistory(t1.id);
  await db.recordPlayHistory(t2.id);
  await db.saveLastPlayback({ playlistId: db.ROOT_FOLDER_ID, trackId: t1.id, position: 10 });

  const txLog1 = [];
  fakeIdb.hooks.onTransaction = (info) => txLog1.push(info);
  await db.deleteTrack(t1.id);
  fakeIdb.hooks.onTransaction = null;

  assert.equal(txLog1.length, 1, 'deleteTrack should be a single atomic transaction');
  assert.equal(await db.getLastPlayback(), null, 'lastPlayback for deleted track must be cleared');
  assert.deepEqual((await db.getMeta('playHistory', [])).map((h) => h.trackId), [t2.id]);

  await db.saveLastPlayback({ playlistId: db.ROOT_FOLDER_ID, trackId: t2.id, position: 15 });
  const txLog2 = [];
  fakeIdb.hooks.onTransaction = (info) => txLog2.push(info);
  await db.deleteTracks([t2.id]);
  fakeIdb.hooks.onTransaction = null;

  assert.equal(txLog2.length, 1, 'deleteTracks should be a single atomic transaction');
  assert.equal(await db.getLastPlayback(), null, 'lastPlayback for batch-deleted track must be cleared');
  assert.deepEqual(await db.getMeta('playHistory', []), []);
});

test('Issue #3: moveFolder validates target inside one transaction and listTracksRecursive survives cycles', async () => {
  await resetDbForTest();
  const fA = await db.createPlaylist('Folder A');
  const fB = await db.createPlaylist('Folder B');

  // Non-existent target must fail
  assert.equal(await db.moveFolder(fA.id, 'deleted_folder_id'), null);

  // Valid move must run in a single atomic readwrite transaction
  const txLog = [];
  fakeIdb.hooks.onTransaction = (info) => txLog.push(info);
  const moved = await db.moveFolder(fB.id, fA.id);
  fakeIdb.hooks.onTransaction = null;

  assert.equal(moved?.parentId, fA.id);
  assert.equal(txLog.length, 1, 'moveFolder should validate and write in one atomic transaction');
  assert.equal(txLog[0].mode, 'readwrite');

  // Inject legacy corrupted cycle A <-> B directly into store and ensure listTracksRecursive terminates
  const plMap = fakeIdb.getRawStore(db.DB_NAME, 'playlists');
  plMap.set(fA.id, { ...fA, parentId: fB.id });
  plMap.set(fB.id, { ...fB, parentId: fA.id });
  const tracks = await db.listTracksRecursive(fA.id);
  assert.deepEqual(tracks, []);
});

test('Issue #3: moveTracks & addTrackWithBlob reject non-existent target folder and compute max(order)+1 without collisions', async () => {
  await resetDbForTest();
  const src = await db.createPlaylist('Src');
  const dst = await db.createPlaylist('Dst');

  const d0 = await db.addTrackWithBlob({
    playlistId: dst.id,
    title: 'Dest 0',
    fileName: '0.mp3',
    mimeType: 'audio/mpeg',
    blob: new Blob(['0'], { type: 'audio/mpeg' }),
    order: 0,
  });
  const d1 = await db.addTrackWithBlob({
    playlistId: dst.id,
    title: 'Dest 1',
    fileName: '1.mp3',
    mimeType: 'audio/mpeg',
    blob: new Blob(['1'], { type: 'audio/mpeg' }),
    order: 5,
  });
  await db.deleteTrack(d0.id); // Remaining track in dst has order: 5, length: 1

  const s1 = await db.addTrackWithBlob({
    playlistId: src.id,
    title: 'A Moved Track',
    fileName: 'a.mp3',
    mimeType: 'audio/mpeg',
    blob: new Blob(['a'], { type: 'audio/mpeg' }),
    order: 0,
  });

  // Moving into deleted/non-existent folder must fail without orphaning s1
  await assert.rejects(() => db.moveTracks([s1.id], 'missing_folder'), /フォルダが見つかりません/);
  assert.equal((await db.getTrack(s1.id)).playlistId, src.id);

  // Adding track into non-existent folder must fail without writing track or blob
  await assert.rejects(
    () =>
      db.addTrackWithBlob({
        playlistId: 'missing_folder',
        title: 'Orphan',
        fileName: 'o.mp3',
        mimeType: 'audio/mpeg',
        blob: new Blob(['o'], { type: 'audio/mpeg' }),
      }),
    /フォルダが見つかりません/
  );
  assert.equal(fakeIdb.getRawStore(db.DB_NAME, 'blobs').size, 2);

  // Moving s1 into dst must assign order 6 (> 5), not order 1 (length)
  const movedCount = await db.moveTracks([s1.id], dst.id);
  assert.equal(movedCount, 1);
  const dstTracks = await db.listTracksByPlaylist(dst.id);
  assert.deepEqual(
    dstTracks.map((t) => ({ id: t.id, order: t.order })),
    [
      { id: d1.id, order: 5 },
      { id: s1.id, order: 6 },
    ]
  );
});

test('Issue #3: createPlaylist falls back on whitespace-only name and rejects non-existent parent', async () => {
  await resetDbForTest();
  const f = await db.createPlaylist('   ');
  assert.equal(f.name, '新しいフォルダ');
  await assert.rejects(() => db.createPlaylist('Child', 'missing_parent'), /フォルダが見つかりません/);
});

test('Issue #9: clearAllDataAndCaches signals SW, unregisters SW before deleting caches, and deletes IndexedDB', async () => {
  await resetDbForTest();
  await db.createPlaylist('To Wipe');
  const order = [];

  globalThis.caches = {
    keys: async () => ['echo-pocket-shell-v10'],
    delete: async (k) => {
      order.push(`cache.delete:${k}`);
      return true;
    },
  };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    writable: true,
    value: {
      serviceWorker: {
        controller: {
          postMessage: (msg, ports) => {
            order.push(`sw.postMessage:${msg.type}`);
            ports?.[0]?.postMessage?.({ ok: true });
          },
        },
        getRegistrations: async () => [
          {
            unregister: async () => {
              order.push('sw.unregister');
              return true;
            },
          },
        ],
      },
    },
  });

  await db.clearAllDataAndCaches();

  const swUnregIdx = order.indexOf('sw.unregister');
  const cacheDelIdx = order.indexOf('cache.delete:echo-pocket-shell-v10');
  assert.ok(swUnregIdx >= 0 && cacheDelIdx >= 0, `Expected SW unregister and cache delete, got ${order}`);
  assert.ok(swUnregIdx < cacheDelIdx, `SW must unregister before deleting caches, got ${order}`);
  assert.equal(
    fakeIdb.deletedDatabases.includes(db.DB_NAME),
    true,
    'clearAllDataAndCaches must delete the IndexedDB database'
  );
});

test('Issue #11: concurrent saveSettings, recordPlayHistory, and ensureFolderPath remain atomic without lost updates or duplicate folders', async () => {
  await resetDbForTest();

  // 1. Concurrent saveSettings must preserve both keys (no lost update)
  await Promise.all([
    db.saveSettings({ playbackRate: 1.3 }),
    db.saveSettings({ repeatMode: 'all' }),
    db.saveSettings({ theme: 'dark' }),
  ]);
  const settings = await db.getSettings();
  assert.equal(settings.playbackRate, 1.3, 'playbackRate must not be clobbered');
  assert.equal(settings.repeatMode, 'all', 'repeatMode must not be clobbered');
  assert.equal(settings.theme, 'dark', 'theme must not be clobbered');

  // 2. Concurrent recordPlayHistory must keep both tracks
  await Promise.all([db.recordPlayHistory('trk_a'), db.recordPlayHistory('trk_b')]);
  const rawHist = await db.getMeta('playHistory', []);
  const ids = rawHist.map((h) => h.trackId).sort();
  assert.deepEqual(ids, ['trk_a', 'trk_b'], 'Concurrent recordPlayHistory must not drop earlier track');

  // 3. Concurrent ensureFolderPath with shared parent must not duplicate parent folder
  const [leaf1, leaf2] = await Promise.all([
    db.ensureFolderPath(['TOEIC', 'Unit 1']),
    db.ensureFolderPath(['TOEIC', 'Unit 2']),
  ]);
  const allFolders = await db.listPlaylists();
  const toeicFolders = allFolders.filter((f) => f.name === 'TOEIC' && f.parentId === null);
  assert.equal(toeicFolders.length, 1, `Expected 1 TOEIC parent folder, got ${toeicFolders.length}`);
  assert.equal(leaf1.parentId, toeicFolders[0].id);
  assert.equal(leaf2.parentId, toeicFolders[0].id);
});

test('Issue #36: deleting old parent after moving child subfolder preserves surviving track lastPlayback and deleteDatabase waits past onblocked', async () => {
  await resetDbForTest();
  const parent = await db.createPlaylist('Parent');
  const child = await db.createPlaylist('Child', parent.id);
  const track = await db.addTrackWithBlob({
    playlistId: child.id,
    title: 'Lesson 1',
    fileName: '01.mp3',
    mimeType: 'audio/mpeg',
    blob: new Blob(['abc'], { type: 'audio/mpeg' }),
    order: 0,
  });

  // Simulate playing nested:Parent on track inside Child, then moving Child to root and deleting Parent
  await db.saveLastPlayback({ playlistId: `nested:${parent.id}`, trackId: track.id, position: 18 });
  await db.moveFolder(child.id, null);
  await db.deletePlaylistRecursive(parent.id);

  const last = await db.getLastPlayback();
  assert.equal(last?.trackId, track.id, 'Surviving track lastPlayback must NOT be wiped when old parent is deleted');
  assert.equal(last?.playlistId, child.id, 'lastPlayback.playlistId must be repaired to surviving folder ID');
  assert.equal(last?.position, 18);

  // Verify clearAllDataAndCaches waits for onsuccess even when onblocked fires first
  let deleteCompleted = false;
  fakeIdb.hooks.onDeleteDatabase = ({ name, req }) => {
    req.onblocked?.({ target: req });
    setTimeout(() => {
      fakeIdb._dbs.delete(name);
      fakeIdb.deletedDatabases.push(name);
      deleteCompleted = true;
      req.onsuccess?.({ target: req });
    }, 30);
    return 'handled';
  };
  globalThis.caches = { keys: async () => [], delete: async () => true };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    writable: true,
    value: { serviceWorker: { controller: null, getRegistrations: async () => [] } },
  });

  await db.clearAllDataAndCaches();
  assert.equal(deleteCompleted, true, 'clearAllDataAndCaches must wait for onsuccess after onblocked');
});



