import test from 'node:test';
import assert from 'node:assert/strict';
import { installFakeIndexedDB } from './helpers/fake-idb.js';
import { installFakeBrowserEnv } from './helpers/fake-browser.js';

let fakeIdb = installFakeIndexedDB();
let browser = installFakeBrowserEnv({ swControlled: false });

const db = await import('../src/db.js');
const { AudioPlayerController } = await import('../src/player.js');

async function setupEnv({ swControlled = false } = {}) {
  for (const conn of fakeIdb.openedConnections) {
    conn.onclose?.();
    conn.close();
  }
  fakeIdb = installFakeIndexedDB();
  browser = installFakeBrowserEnv({ swControlled });

  const folder = await db.createPlaylist('Test Book');
  const tracks = [];
  for (let i = 1; i <= 3; i += 1) {
    tracks.push(
      await db.addTrackWithBlob({
        playlistId: folder.id,
        title: `Track ${i}`,
        fileName: `0${i}.mp3`,
        mimeType: 'audio/mpeg',
        blob: new Blob([`audio-data-${i}`], { type: 'audio/mpeg' }),
        duration: 60,
        order: i - 1,
      })
    );
  }
  const player = new AudioPlayerController();
  return { folder, tracks, player };
}

test('Issue #4: overlapping loadTrack(A) then loadTrack(B) keeps B active without leaking ObjectURL or clobbering lastPlayback', async () => {
  const { folder, tracks, player } = await setupEnv({ swControlled: false });
  const [t1, t2] = tracks;

  // Delay blob fetch for Track 1 so Track 2 completes first
  let releaseT1Blob;
  const origGetBlob = db.getAudioBlobRecord;
  // Simulate slow Track 1 blob read by pausing its IDB transaction via a controlled promise:
  // Wrap player._loadAudioSource isn't needed — instead intercept FakeIDB get on 'blobs' for t1 by delaying microtask via openDatabase?
  // Simpler: wrap globalThis.indexedDB to delay t1 blob request completion.
  const origTx = fakeIdb.openedConnections[0].transaction.bind(fakeIdb.openedConnections[0]);
  fakeIdb.openedConnections[0].transaction = function (storeNames, mode) {
    const tx = origTx(storeNames, mode);
    const stores = Array.isArray(storeNames) ? storeNames : [storeNames];
    if (mode === 'readonly' && stores.includes('blobs')) {
      const origObjectStore = tx.objectStore.bind(tx);
      tx.objectStore = (name) => {
        const store = origObjectStore(name);
        if (name === 'blobs') {
          const origGet = store.get.bind(store);
          store.get = (key) => {
            const req = origGet(key);
            if (key === t1.id) {
              const origDrain = tx._drain.bind(tx);
              tx._drain = () => {};
              releaseT1Blob = () => {
                tx._drain = origDrain;
                origDrain();
              };
            }
            return req;
          };
        }
        return store;
      };
    }
    return tx;
  };

  const p1 = player.loadTrack(folder, tracks, t1.id, { autoplay: false });
  // Wait a tick so p1 reaches blob read
  await new Promise((r) => setTimeout(r, 10));

  const p2 = player.loadTrack(folder, tracks, t2.id, { autoplay: false });
  await p2;

  assert.equal(player.currentTrack.id, t2.id);
  const t2Url = player.audio.src;
  assert.ok(t2Url.startsWith('blob:mock/'));

  // Now release the stale Track 1 blob fetch
  assert.ok(releaseT1Blob, 'Expected Track 1 blob fetch to be pending');
  releaseT1Blob();
  await p1;

  // Track 2 MUST remain active and Track 1 must NOT overwrite audio.src, currentTrack, or lastPlayback
  assert.equal(player.currentTrack.id, t2.id, 'Stale loadTrack(A) must not overwrite currentTrack');
  assert.equal(player.audio.src, t2Url, 'Stale loadTrack(A) must not overwrite audio.src');
  assert.equal(browser.activeObjectUrls.size, 1, 'Only Track 2 ObjectURL should remain active (no leak)');
  assert.equal(browser.activeObjectUrls.has(t2Url), true);
  const last = await db.getLastPlayback();
  assert.equal(last.trackId, t2.id, 'Stale loadTrack(A) must not overwrite meta.lastPlayback');
  assert.ok(origGetBlob);
});

test('Issue #4: rapid double nextTrack advances two tracks without clobbering middle track position', async () => {
  const { folder, tracks, player } = await setupEnv({ swControlled: true });
  await db.updateTrackMeta(tracks[1].id, { position: 25 });
  tracks[1] = { ...tracks[1], position: 25 };

  await player.loadTrack(folder, tracks, tracks[0].id, { autoplay: false });
  player.audio.emitLoadedMetadata(60);
  player.audio.currentTime = 42;
  assert.equal(player.currentIndex, 0);

  // Fire two nextTrack calls back-to-back without awaiting the first
  const p1 = player.nextTrack();
  const p2 = player.nextTrack();
  await Promise.all([p1, p2]);

  assert.equal(player.currentIndex, 2, 'Two rapid nextTrack taps must land on index 2');
  assert.equal(player.currentTrack.id, tracks[2].id);
  assert.equal((await db.getTrack(tracks[1].id)).position, 25, 'Skipped track position must stay intact');
});

test('Issue #4: stopAndClear cancels in-flight loadTrack and does not revoke active src before replacing it', async () => {
  const { folder, tracks, player } = await setupEnv({ swControlled: false });
  const [t1, t2] = tracks;

  await player.loadTrack(folder, tracks, t1.id, { autoplay: false });
  const t1Url = player.audio.src;

  // Switch to Track 2 and check that t1Url was NOT revoked while still assigned to audio.src
  browser.revokeAuditEvents.length = 0;
  await player.loadTrack(folder, tracks, t2.id, { autoplay: false });
  const revokedT1 = browser.revokeAuditEvents.find((e) => e.url === t1Url);
  assert.ok(revokedT1, 'Old ObjectURL must be revoked after switching');
  assert.equal(
    revokedT1.wasStillAudioSrc,
    false,
    'Old ObjectURL must not be revoked while audio.src still points to it'
  );

  // Now start loading t1 with a delayed blob read, then call stopAndClear mid-flight
  let releaseBlob;
  const conn = fakeIdb.openedConnections[0];
  const origTx = conn.transaction.bind(conn);
  conn.transaction = function (storeNames, mode) {
    const tx = origTx(storeNames, mode);
    const stores = Array.isArray(storeNames) ? storeNames : [storeNames];
    if (mode === 'readonly' && stores.includes('blobs')) {
      const origStore = tx.objectStore.bind(tx);
      tx.objectStore = (name) => {
        const store = origStore(name);
        if (name === 'blobs') {
          const origGet = store.get.bind(store);
          store.get = (key) => {
            const req = origGet(key);
            const origDrain = tx._drain.bind(tx);
            tx._drain = () => {};
            releaseBlob = () => {
              tx._drain = origDrain;
              origDrain();
            };
            return req;
          };
        }
        return store;
      };
    }
    return tx;
  };

  const loadPromise = player.loadTrack(folder, tracks, t1.id, { autoplay: true });
  await new Promise((r) => setTimeout(r, 10));
  player.stopAndClear();
  assert.ok(releaseBlob);
  releaseBlob();
  await loadPromise;

  assert.equal(player.currentTrack, null, 'stopAndClear must not be undone by in-flight loadTrack');
  assert.equal(player.audio.src, '', 'audio.src must stay cleared');
  assert.equal(browser.activeObjectUrls.size, 0, 'No leaked ObjectURLs after stopAndClear');
});

test('Issue #5: SW error fallback preserves pendingSeekTime instead of resetting to 0', async () => {
  const { folder, tracks, player } = await setupEnv({ swControlled: true });
  const [t1] = tracks;

  await player.loadTrack(folder, tracks, t1.id, { autoplay: false, startAt: 42.5 });
  assert.equal(player.usedSwUrl, true);
  assert.equal(player.pendingSeekTime, 42.5);

  // Trigger SW audio error while audio.currentTime is still 0 (finite!)
  player.audio.emitError();
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(player.usedSwUrl, false, 'Should fall back to direct Blob URL');
  assert.equal(
    player.pendingSeekTime,
    42.5,
    'Fallback must preserve pendingSeekTime 42.5 instead of resetting to 0'
  );
  assert.equal(player.getCurrentTime(), 42.5);
});

test('Issue #5: switching tracks does not write Track A time onto Track B, and pendingSeekTime survives readyState=1 before loadedmetadata', async () => {
  const { folder, tracks, player } = await setupEnv({ swControlled: false });
  const [t1, t2] = tracks;
  await db.updateTrackMeta(t2.id, { position: 35 });
  tracks[1] = { ...t2, position: 35 };

  await player.loadTrack(folder, tracks, t1.id, { autoplay: false, startAt: 18 });
  player.audio.emitLoadedMetadata(60);
  player.audio.currentTime = 18;

  // Delay Track 2 blob load so audio element still holds Track 1 (readyState=1, currentTime=18)
  let releaseT2Blob;
  const conn = fakeIdb.openedConnections[0];
  const origTx = conn.transaction.bind(conn);
  conn.transaction = function (storeNames, mode) {
    const tx = origTx(storeNames, mode);
    const stores = Array.isArray(storeNames) ? storeNames : [storeNames];
    if (mode === 'readonly' && stores.includes('blobs')) {
      const origStore = tx.objectStore.bind(tx);
      tx.objectStore = (name) => {
        const store = origStore(name);
        if (name === 'blobs') {
          const origGet = store.get.bind(store);
          store.get = (key) => {
            const req = origGet(key);
            if (key === t2.id) {
              const origDrain = tx._drain.bind(tx);
              tx._drain = () => {};
              releaseT2Blob = () => {
                tx._drain = origDrain;
                origDrain();
              };
            }
            return req;
          };
        }
        return store;
      };
    }
    return tx;
  };

  const p2 = player.loadTrack(folder, tracks, t2.id, { autoplay: false });
  await new Promise((r) => setTimeout(r, 10));

  // While Track 2 is still fetching its blob, simulate timeupdate/visibility persist from Track 1
  await player.persistCurrentPosition();
  assert.equal(
    (await db.getTrack(t2.id)).position,
    35,
    'Mid-switch persistCurrentPosition must NOT overwrite Track 2 saved position with Track 1 time'
  );

  releaseT2Blob();
  await p2;

  // Simulate readyState becoming 1 just before loadedmetadata runs
  player.audio.readyState = 1;
  player.audio.currentTime = 0;
  assert.equal(
    player.getCurrentTime(),
    35,
    'getCurrentTime must still return pendingSeekTime until loadedmetadata actually applies seek'
  );
});

test('Issue #5: stopAndClear clears MediaMetadata, sleep timer, suppresses pause playbackState overwrite and spurious error', async () => {
  const { folder, tracks, player } = await setupEnv({ swControlled: true });
  const [t1] = tracks;

  await player.loadTrack(folder, tracks, t1.id, { autoplay: true });
  player.audio.emitLoadedMetadata(60);
  player.setSleepTimer('15');
  assert.equal(player.sleep.mode, 'timed');
  assert.ok(browser.mediaSession.metadata);

  const errors = [];
  player.addEventListener('error', (e) => errors.push(e.detail));

  await db.deleteTrack(t1.id);
  player.stopAndClear();
  // Let async 'pause' microtask flush
  await new Promise((r) => setTimeout(r, 10));

  // Emit error after stopAndClear (e.g. empty src load)
  player.audio.emitError();

  assert.equal(browser.mediaSession.metadata, null, 'MediaMetadata must be cleared on stopAndClear');
  assert.equal(
    browser.mediaSession.playbackState,
    'none',
    'Async pause event must not overwrite playbackState back to paused'
  );
  assert.equal(player.sleep.mode, 'off', 'Sleep timer must be cancelled on stopAndClear');
  assert.equal(errors.length, 0, 'Error event after stopAndClear must not emit spurious error toast');
  assert.equal(
    await db.getLastPlayback(),
    null,
    'Async pause event from stopAndClear must not resurrect deleted track in lastPlayback'
  );
});

test('Issue #6: syncFromLibrary follows moved playing track without stopping playback and keeps nested:/__favorites__ queues synced', async () => {
  const { folder: fA, tracks: aTracks, player } = await setupEnv({ swControlled: true });
  const fSub = await db.createPlaylist('Sub 1', fA.id);
  const fB = await db.createPlaylist('Folder B');
  const subTrack = await db.addTrackWithBlob({
    playlistId: fSub.id,
    title: 'Sub Track',
    fileName: 'sub.mp3',
    mimeType: 'audio/mpeg',
    blob: new Blob(['sub'], { type: 'audio/mpeg' }),
    duration: 30,
    order: 0,
  });

  // 1. Play Track 1 in Folder A, then move Track 1 to Folder B
  await player.loadTrack(fA, aTracks, aTracks[0].id, { autoplay: true });
  assert.equal(player.currentTrack.id, aTracks[0].id);
  await db.moveTracks([aTracks[0].id], fB.id);

  assert.equal(typeof player.syncFromLibrary, 'function', 'player.syncFromLibrary must exist');
  let [allFolders, allTracks, favorites] = await Promise.all([
    db.listPlaylists(),
    db.listAllTracks(),
    db.listFavoriteTracks(),
  ]);
  player.syncFromLibrary({ allFolders, allTracks, favorites });

  assert.equal(player.currentTrack?.id, aTracks[0].id, 'Moving playing track must NOT stop playback');
  assert.equal(player.playlist?.id, fB.id, 'Player playlist must follow moved track to Folder B');
  assert.equal(player.playlist?.name, 'Folder B');
  assert.equal(player.audio.paused, false);

  // 2. Play nested:fA ("すべて再生"), move fB under fA, delete aTracks[2], rename fA
  const nestedTracks = await db.listTracksRecursive(fA.id);
  await player.loadTrack(
    { id: `nested:${fA.id}`, name: `${fA.name}（配下すべて）` },
    nestedTracks,
    subTrack.id,
    { autoplay: true }
  );
  await db.deleteTrack(aTracks[2].id);
  await db.renamePlaylist(fA.id, 'Renamed Book');
  await db.renameTrack(subTrack.id, 'Renamed Sub Track');

  [allFolders, allTracks, favorites] = await Promise.all([
    db.listPlaylists(),
    db.listAllTracks(),
    db.listFavoriteTracks(),
  ]);
  player.syncFromLibrary({ allFolders, allTracks, favorites });

  assert.equal(player.playlist.id, `nested:${fA.id}`, 'nested: prefix must be preserved');
  assert.equal(player.playlist.name, 'Renamed Book（配下すべて）');
  assert.equal(player.currentTrack.id, subTrack.id);
  assert.equal(player.currentTrack.title, 'Renamed Sub Track');
  assert.equal(
    player.tracks.some((t) => t.id === aTracks[2].id),
    false,
    'Deleted track must be removed from nested queue'
  );
  assert.equal(browser.mediaSession.metadata.title, 'Renamed Sub Track');

  // 3. Play __favorites__ queue and delete a non-playing favorite track
  await db.toggleTrackFavorite(subTrack.id);
  await db.toggleTrackFavorite(aTracks[1].id);
  favorites = await db.listFavoriteTracks();
  await player.loadTrack({ id: '__favorites__', name: 'お気に入り' }, favorites, subTrack.id, {
    autoplay: true,
  });
  await db.deleteTrack(aTracks[1].id);

  [allFolders, allTracks, favorites] = await Promise.all([
    db.listPlaylists(),
    db.listAllTracks(),
    db.listFavoriteTracks(),
  ]);
  player.syncFromLibrary({ allFolders, allTracks, favorites });

  assert.equal(player.playlist.id, '__favorites__');
  assert.equal(player.tracks.length, 1);
  assert.equal(player.tracks[0].id, subTrack.id);
});

test('Issue #7: A-B repeat loops back to A on ended instead of advancing track, skips seek while seeking, and avoids 0s end-of-track loop', async () => {
  const { folder, tracks, player } = await setupEnv({ swControlled: true });
  await player.loadTrack(folder, tracks, tracks[0].id, { autoplay: true });
  player.audio.emitLoadedMetadata(10);

  // 1. Set A at track end (9.95s) and immediately set B -> must maintain >= 0.3s span without 0s loop
  player.audio.currentTime = 9.95;
  player.toggleAB();
  player.toggleAB();
  assert.equal(player.ab.active, true);
  assert.ok(player.ab.b - player.ab.a >= 0.3, `Expected A-B span >= 0.3s, got ${player.ab.b - player.ab.a}`);

  // nudgeA(+0.5) must never move A backward
  const prevA = player.ab.a;
  player.nudgeA(0.5);
  assert.ok(player.ab.a >= prevA, `nudgeA(+0.5) must not move A backward (${prevA} -> ${player.ab.a})`);

  // 2. While audio.seeking is true, _checkABLoop must not repeatedly re-seek
  player.audio.seeking = true;
  player.audio.currentTime = player.ab.b + 0.1;
  player._checkABLoop();
  assert.equal(player.audio.currentTime, player.ab.b + 0.1, '_checkABLoop must wait while audio.seeking is true');
  player.audio.seeking = false;

  // 3. If track fires 'ended' while A-B is active (e.g. lock screen or B at track end), loop back to A
  player.audio.emitEnded();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(player.currentTrack.id, tracks[0].id, 'A-B active must stay on same track on ended');
  assert.equal(player.ab.active, true, 'A-B must stay active on ended');
  assert.equal(player.audio.currentTime, player.ab.a, 'Audio must seek back to A point on ended');
  assert.equal(player.audio.paused, false, 'Audio must resume playing from A point');
});

test('Issue #7: timed sleep timer expires via timeupdate even if setInterval is throttled in background', async () => {
  const { folder, tracks, player } = await setupEnv({ swControlled: true });
  await player.loadTrack(folder, tracks, tracks[0].id, { autoplay: true });
  player.audio.emitLoadedMetadata(60);

  const notices = [];
  player.addEventListener('notice', (e) => notices.push(e.detail.message));

  player.setSleepTimer('5');
  // Simulate iOS background throttling: force endTime into the past and emit timeupdate before interval fires
  player.sleep.endTime = Date.now() - 1000;
  player.audio.emitTimeUpdate(12);

  assert.equal(player.audio.paused, true, 'Audio must pause immediately when timeupdate sees expired sleep timer');
  assert.equal(player.sleep.mode, 'off', 'Sleep timer must be cleared upon expiry');
  assert.equal(player.audio.volume, 1, 'Volume must be restored to 1');
  assert.ok(notices.some((m) => m.includes('スリープタイマー')));
});

test('Issue #11: rapid playback rate steps and cycleRepeatMode taps apply optimistically without losing clicks', async () => {
  const { player } = await setupEnv({ swControlled: true });

  // Simulate 3 rapid +0.1 taps just like stepPlaybackRate() in src/app.js (without awaiting between taps)
  const tap = () => {
    const cur = Math.round((Number(player.settings.playbackRate) || 1.0) * 10) / 10;
    const next = Math.round(Math.min(2.0, Math.max(0.5, cur + 0.1)) * 10) / 10;
    return player.setPlaybackRate(next);
  };

  const p1 = tap();
  const p2 = tap();
  const p3 = tap();
  const r1 = player.cycleRepeatMode();
  const r2 = player.cycleRepeatMode();

  await Promise.all([p1, p2, p3, r1, r2]);

  assert.equal(player.settings.playbackRate, 1.3, '3 rapid +0.1 taps from 1.0 must reach 1.3');
  assert.equal(player.audio.playbackRate, 1.3, 'Audio playbackRate must match 1.3');
  assert.equal(player.settings.repeatMode, 'one', '2 rapid repeat taps from sequential must reach one');

  const persisted = await db.getSettings();
  assert.equal(persisted.playbackRate, 1.3, 'Persisted playbackRate must be 1.3');
  assert.equal(persisted.repeatMode, 'one', 'Persisted repeatMode must be one');
});

test('Issue #16: MediaSession seekbackward/seekforward prioritizes user skipSeconds over OS default seekOffset and refreshes metadata on rename/move', async () => {
  const { folder, tracks, player } = await setupEnv({ swControlled: true });
  await player.setSkipSeconds(3);
  await player.loadTrack(folder, tracks, tracks[0].id, { autoplay: false });
  player.audio.emitLoadedMetadata(60);
  player.audio.currentTime = 20;

  const seekFwd = browser.mediaActionHandlers.get('seekforward');
  const seekBack = browser.mediaActionHandlers.get('seekbackward');
  assert.equal(typeof seekFwd, 'function');
  assert.equal(typeof seekBack, 'function');

  // OS passes default seekOffset: 10, but user configured skipSeconds: 3
  seekFwd({ seekOffset: 10 });
  assert.equal(
    player.audio.currentTime,
    23,
    `seekforward must honor user skipSeconds (3s -> 23s), got ${player.audio.currentTime}s`
  );

  seekBack({ seekOffset: 10 });
  assert.equal(
    player.audio.currentTime,
    20,
    `seekbackward must honor user skipSeconds (3s -> 20s), got ${player.audio.currentTime}s`
  );

  // Verify MediaSession metadata updates after renaming folder & track and moving track
  const dest = await db.createPlaylist('MovedDest');
  await db.renameTrack(tracks[0].id, 'Renamed Unit 01');
  await db.moveTracks([tracks[0].id], dest.id);
  const [allFolders, allTracks, favorites] = await Promise.all([
    db.listPlaylists(),
    db.listAllTracks(),
    db.listFavoriteTracks(),
  ]);
  player.syncFromLibrary({ allFolders, allTracks, favorites });

  assert.equal(browser.mediaSession.metadata?.title, 'Renamed Unit 01');
  assert.equal(browser.mediaSession.metadata?.artist, 'MovedDest');
});

test('Issue #35: timeupdate at 0.2s before iOS seek completes does not wipe pendingSeekTime and retries seeking to saved position', async () => {
  const { folder, tracks, player } = await setupEnv({ swControlled: true });
  await db.updateTrackMeta(tracks[0].id, { position: 42 });
  tracks[0].position = 42;

  // Simulate iOS Safari ignoring currentTime assignment inside loadedmetadata, then playing from 0.2s
  let allowSeek = false;
  let internalTime = 0;
  Object.defineProperty(player.audio, 'currentTime', {
    configurable: true,
    get: () => internalTime,
    set: (v) => {
      if (allowSeek) internalTime = v;
    },
  });

  await player.loadTrack(folder, tracks, tracks[0].id, { autoplay: true });
  player.audio.emitLoadedMetadata(120);
  // Seek was ignored in loadedmetadata -> pendingSeekTime must still be 42
  assert.equal(player.pendingSeekTime, 42);

  // First timeupdate arrives while playing at 0.2s (seek still ignored once)
  internalTime = 0.2;
  player.audio.dispatchEvent(new Event('timeupdate'));
  assert.equal(
    player.pendingSeekTime,
    42,
    'timeupdate at 0.2s must NOT discard pendingSeekTime=42'
  );

  // Now iOS allows seek on the next retry
  allowSeek = true;
  internalTime = 0.4;
  player.audio.dispatchEvent(new Event('timeupdate'));
  assert.equal(internalTime, 42, 'Retry in timeupdate must seek audio to 42s');
  assert.equal(player.pendingSeekTime, null, 'pendingSeekTime should clear once target is reached');
});

test('Issue #35: stale ended event during track switch does not clobber Track B, load pause preserves _wantAutoplay, and missing blob stops Track A', async () => {
  const { folder, tracks, player } = await setupEnv({ swControlled: false });
  const [t1, t2] = tracks;
  await db.updateTrackMeta(t2.id, { position: 33 });
  t2.position = 33;

  // Start playing Track 1
  await player.loadTrack(folder, tracks, t1.id, { autoplay: true });
  player.audio.emitLoadedMetadata(60);
  player.audio.currentTime = 59;

  // Trigger stale ended from Track 1 right after loadTrack(t2) sets currentTrack=t2 synchronously
  const pLoad2 = player.loadTrack(folder, tracks, t2.id, { autoplay: true });
  player.audio.emitEnded();
  await pLoad2;

  assert.equal(player.currentTrack?.id, t2.id, 'Stale ended from Track 1 must NOT advance past Track 2');
  const t2InDb = await db.getTrack(t2.id);
  assert.equal(t2InDb.position, 33, 'Stale ended from Track 1 must NOT reset Track 2 saved position to 0');

  // Verify pause emitted during audio.load() (readyState=0) does NOT clear _wantAutoplay
  player._wantAutoplay = true;
  player.audio.readyState = 0;
  player.audio.dispatchEvent(new Event('pause'));
  assert.equal(player._wantAutoplay, true, 'Abort-pause during source load (readyState=0) must keep _wantAutoplay');

  // Test missing blob stops Track 2 audio cleanly instead of leaving old audio playing
  player.audio.paused = false;
  await db.deleteTrack(tracks[2].id);
  const loadedMissing = await player.loadTrack(folder, tracks, tracks[2].id, { autoplay: true });
  assert.equal(loadedMissing, false);
  assert.equal(player.audio.paused, true, 'Missing blob failure must pause previous audio');
  assert.equal(player.audio.src, '', 'Missing blob failure must clear previous audio src');
});

test('Issue #35: end-of-track sleep timer resets meta.lastPlayback.position to 0 and marks playbackState paused', async () => {
  const { folder, tracks, player } = await setupEnv({ swControlled: true });
  await player.loadTrack(folder, tracks, tracks[0].id, { autoplay: true });
  player.audio.emitLoadedMetadata(60);
  player.audio.currentTime = 55;
  await player.persistCurrentPosition();

  player.setSleepTimer('end-of-track');
  player.audio.emitEnded();
  await new Promise((r) => setTimeout(r, 25));

  const last = await db.getLastPlayback();
  assert.equal(last?.position, 0, `end-of-track sleep must reset lastPlayback.position to 0, got ${last?.position}`);
  assert.equal(browser.mediaSession.playbackState, 'paused');
});



