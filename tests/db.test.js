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
