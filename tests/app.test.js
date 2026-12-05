import test from 'node:test';
import assert from 'node:assert/strict';

import { mountAppForTest } from './helpers/fake-app-dom.js';
import { makeDomError } from './helpers/fake-idb.js';

function makeAudioFile(name, size = 128) {
  const blob = new Blob([new Uint8Array(size)], { type: 'audio/mpeg' });
  blob.name = name;
  return blob;
}

test('Issue #12: partial import failure keeps error visible instead of overwriting with success toast', async () => {
  const app = await mountAppForTest();
  let blobPuts = 0;
  app.fakeIdb.hooks.onRequest = ({ op, store }) => {
    if (op === 'put' && store === 'blobs') {
      blobPuts += 1;
      if (blobPuts === 2) {
        throw makeDomError('QuotaExceededError', 'Storage full');
      }
    }
  };

  const file1 = makeAudioFile('01_ok.mp3');
  const file2 = makeAudioFile('02_fail.mp3');
  const input = app.els('audioFileInput');
  input.dispatchEvent({ type: 'change', target: { files: [file1, file2] } });
  await app.flush(60);

  const lastToast = app.toastLog[app.toastLog.length - 1] || '';
  assert.ok(
    lastToast.includes('エラー') || lastToast.includes('失敗'),
    `Final toast must preserve partial failure error instead of pure success; got: "${lastToast}"`
  );
  assert.ok(lastToast.includes('1曲'), `Final toast should also report 1 saved track; got: "${lastToast}"`);
});

test('Issue #12: rapid double click on demo import and folder form submit does not create duplicates', async () => {
  const app = await mountAppForTest();

  // Rapid double-click on demo button
  app.els('emptyDemoBtn').click();
  app.els('emptyDemoBtn').click();
  await app.flush(80);

  let folders = await app.db.listPlaylists();
  const demoFolders = folders.filter((f) => f.name === 'テスト英語トレーニング');
  assert.equal(demoFolders.length, 1, `Expected 1 demo folder on rapid double click, got ${demoFolders.length}`);

  // Rapid double-submit on create folder form
  app.els('btnCreateFolder').click();
  app.els('playlistNameInput').value = 'DuplicateTest';
  app.els('playlistForm').dispatchEvent({ type: 'submit', preventDefault() {} });
  app.els('playlistForm').dispatchEvent({ type: 'submit', preventDefault() {} });
  await app.flush(60);

  folders = await app.db.listPlaylists();
  const created = folders.filter((f) => f.name === 'DuplicateTest');
  assert.equal(created.length, 1, `Expected 1 created folder on rapid double submit, got ${created.length}`);
});

test('Issue #12: async UI handlers catch DB failures with error toast instead of unhandled rejection', async () => {
  const app = await mountAppForTest();
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);

  try {
    app.fakeIdb.hooks.onRequest = ({ op }) => {
      if (op === 'put') {
        throw makeDomError('QuotaExceededError', 'Disk full');
      }
    };

    app.els('emptyDemoBtn').click();
    app.els('btnClearHistory').click();
    await app.flush(80);

    assert.equal(
      unhandled.length,
      0,
      `Expected zero unhandled rejections, got: ${unhandled.map((e) => e?.message || e).join('; ')}`
    );
    assert.ok(
      app.toastLog.some((msg) => msg.includes('エラー') || msg.includes('失敗')),
      `Expected error toast when async UI action fails; log: ${JSON.stringify(app.toastLog)}`
    );
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('Issue #13: scrubber ArrowRight does not bubble to document and double-skip', async () => {
  const app = await mountAppForTest();
  const folder = await app.db.createPlaylist('KeyboardTest');
  const track = await app.db.addTrackWithBlob({
    playlistId: folder.id,
    title: '01 Track',
    fileName: '01.mp3',
    mimeType: 'audio/mpeg',
    blob: new Blob([new Uint8Array(64)], { type: 'audio/mpeg' }),
    duration: 60,
    order: 0,
  });

  // Load track via demo-free path: navigate into folder and click play
  app.els('emptyDemoBtn').click();
  await app.flush(60);
  const audio = app.audio();
  audio.emitLoadedMetadata(60);
  audio.currentTime = 10;

  let prevented = false;
  app.els('scrubberWrap').dispatchEvent({
    type: 'keydown',
    key: 'ArrowRight',
    bubbles: true,
    preventDefault() {
      prevented = true;
    },
  });

  assert.equal(prevented, true);
  // Default skipSeconds is 5s: 10 + 5 = 15 (NOT 20 from double-skip!)
  assert.equal(audio.currentTime, 15, `Expected single 5s skip to 15s, got ${audio.currentTime}s`);
});

test('Issue #13 / iOS bezel guard: desktop scrubber is not hijacked, and mobile left-edge blocks iOS white-screen back even at root folder', async () => {
  // 1. Desktop 2-column mode: touchmove on #scrubberWrap must NOT translate #foldersModePane
  const desktopApp = await mountAppForTest({ desktop: true });
  const scrubber = desktopApp.els('scrubberWrap');
  const pane = desktopApp.els('foldersModePane');

  scrubber.dispatchEvent({
    type: 'touchstart',
    bubbles: true,
    touches: [{ clientX: 200, clientY: 100 }],
  });
  scrubber.dispatchEvent({
    type: 'touchmove',
    bubbles: true,
    touches: [{ clientX: 120, clientY: 100 }],
  });

  assert.equal(
    pane.style.transform || '',
    '',
    `Touching #scrubberWrap on desktop must not drag library pane; got transform="${pane.style.transform}"`
  );

  // 2. Mobile root folder (no parent to go back to): left-edge touchstart (x=8, x=22) MUST preventDefault
  //    so iOS WebKit's native edge swipe never slides in a blank white history snapshot.
  const mobileApp = await mountAppForTest({ desktop: false });
  mobileApp.doc.querySelectorAll('.tab-btn').find((b) => b.dataset.tab === 'library').click();
  await mobileApp.flush(20);

  for (const x of [8, 22]) {
    let prevented = false;
    mobileApp.els('folderList').dispatchEvent({
      type: 'touchstart',
      bubbles: true,
      touches: [{ clientX: x, clientY: 120 }],
      preventDefault() {
        prevented = true;
      },
    });
    assert.equal(
      prevented,
      true,
      `Mobile root-folder left-edge touchstart (x=${x}) must call preventDefault to block iOS white-screen back`
    );
  }

  // 3. Mobile non-edge touch (x=60) and interactive edge controls (.tab-bar) must NOT preventDefault
  let nonEdgePrevented = false;
  mobileApp.els('folderList').dispatchEvent({
    type: 'touchstart',
    bubbles: true,
    touches: [{ clientX: 60, clientY: 120 }],
    preventDefault() {
      nonEdgePrevented = true;
    },
  });
  assert.equal(nonEdgePrevented, false, 'Non-edge touch (x=60) must not preventDefault');

  let tabBarPrevented = false;
  mobileApp.els('tabBar').dispatchEvent({
    type: 'touchstart',
    bubbles: true,
    touches: [{ clientX: 8, clientY: 700 }],
    preventDefault() {
      tabBarPrevented = true;
    },
  });
  assert.equal(tabBarPrevented, false, 'Touching .tab-bar left edge must not preventDefault');

  // 4. Mobile Player tab left-edge touchstart must also guard against iOS white-screen back
  mobileApp.doc.querySelectorAll('.tab-btn').find((b) => b.dataset.tab === 'player').click();
  let playerEdgePrevented = false;
  mobileApp.els('viewPlayer').dispatchEvent({
    type: 'touchstart',
    bubbles: true,
    touches: [{ clientX: 8, clientY: 200 }],
    preventDefault() {
      playerEdgePrevented = true;
    },
  });
  assert.equal(
    playerEdgePrevented,
    true,
    'Mobile Player left-edge touchstart must also call preventDefault to block iOS white-screen back'
  );
});

test('Issue #13: scrolled player view ignores swipe-down, and dragging back up clears transform', async () => {
  const app = await mountAppForTest({ desktop: false });
  const vp = app.els('viewPlayer');

  // Case A: window is scrolled down -> downward drag must not hijack scroll
  app.window.scrollY = 120;
  vp.dispatchEvent({ type: 'touchstart', touches: [{ clientX: 150, clientY: 200 }] });
  vp.dispatchEvent({ type: 'touchmove', touches: [{ clientX: 150, clientY: 280 }] });
  assert.equal(
    vp.style.transform || '',
    '',
    'Player swipe-down must not activate when page is scrolled down'
  );

  // Case B: at top (scrollY = 0), drag down then drag back above startY -> transform must reset
  app.window.scrollY = 0;
  vp.dispatchEvent({ type: 'touchstart', touches: [{ clientX: 150, clientY: 200 }] });
  vp.dispatchEvent({ type: 'touchmove', touches: [{ clientX: 150, clientY: 260 }] });
  assert.ok(vp.style.transform.includes('translateY'), 'Should transform while dragging down');
  vp.dispatchEvent({ type: 'touchmove', touches: [{ clientX: 150, clientY: 190 }] });
  assert.equal(
    vp.style.transform,
    '',
    `Dragging back up above startY must clear transform; got "${vp.style.transform}"`
  );
});

test('Issue #13: popstate closes open sheet instead of navigating folder, and dismissPlayerToLibrary timer cancels on tab switch', async () => {
  const app = await mountAppForTest({ desktop: false });

  // Switch to library, create a subfolder (opens it), then open addActionSheet
  const libTabBtn = app.doc.querySelectorAll('.tab-btn').find((b) => b.dataset.tab === 'library');
  const settingsTabBtn = app.doc.querySelectorAll('.tab-btn').find((b) => b.dataset.tab === 'settings');
  libTabBtn.click();
  app.els('btnCreateFolder').click();
  app.els('playlistNameInput').value = 'SubfolderA';
  app.els('playlistForm').dispatchEvent({ type: 'submit', preventDefault() {} });
  await app.flush(50);

  assert.equal(app.els('playlistHeading').textContent, 'SubfolderA');

  // Open a modal sheet and trigger popstate
  app.els('btnOpenAddSheet').click();
  assert.equal(app.els('addActionSheet').hidden, false);

  app.window.dispatchEvent({ type: 'popstate', state: { epGuard: true } });
  await app.flush(220);

  assert.equal(app.els('addActionSheet').hidden, true, 'popstate should close the open modal sheet');
  assert.equal(
    app.els('playlistHeading').textContent,
    'SubfolderA',
    'popstate while modal open must NOT navigate folder behind the sheet'
  );

  // Now switch to player, tap drag handle (starts 190ms dismiss timer), immediately switch to settings
  const playerTabBtn = app.doc.querySelectorAll('.tab-btn').find((b) => b.dataset.tab === 'player');
  playerTabBtn.click();
  app.els('playerDragHandle').click();
  settingsTabBtn.click();
  await app.flush(240);

  assert.equal(
    app.els('viewSettings').classList.contains('is-active'),
    true,
    'Switching to Settings must cancel pending dismissPlayerToLibrary timer'
  );
});

test('Issue #14: search-filtered select-all and batch delete only affect visible tracks and never delete hidden tracks', async () => {
  const app = await mountAppForTest({ confirmResult: true });

  // Create 3 tracks directly in root folder
  const t1 = await app.db.addTrackWithBlob({
    playlistId: app.db.ROOT_FOLDER_ID,
    title: 'Unit 1 - Listening',
    fileName: 'u1_a.mp3',
    mimeType: 'audio/mpeg',
    blob: new Blob([new Uint8Array(32)], { type: 'audio/mpeg' }),
    order: 0,
  });
  const t2 = await app.db.addTrackWithBlob({
    playlistId: app.db.ROOT_FOLDER_ID,
    title: 'Unit 1 - Shadowing',
    fileName: 'u1_b.mp3',
    mimeType: 'audio/mpeg',
    blob: new Blob([new Uint8Array(32)], { type: 'audio/mpeg' }),
    order: 1,
  });
  const t3 = await app.db.addTrackWithBlob({
    playlistId: app.db.ROOT_FOLDER_ID,
    title: 'Unit 2 - Review',
    fileName: 'u2_a.mp3',
    mimeType: 'audio/mpeg',
    blob: new Blob([new Uint8Array(32)], { type: 'audio/mpeg' }),
    order: 2,
  });

  // Trigger library refresh by opening root via settings/library flow or creating/navigating
  app.els('deckPlaylistPill').click();
  await app.flush(40);

  // Enter selection mode
  app.els('menuToggleSelect').click();

  // Filter to "Unit 1"
  app.els('trackSearchInput').value = 'Unit 1';
  app.els('trackSearchInput').dispatchEvent({ type: 'input' });

  // Click "Select All" -> must only select the 2 visible Unit 1 tracks
  app.els('btnSelectAllTracks').click();
  assert.equal(
    app.els('selectionCountLabel').textContent,
    '2曲を選択',
    `Select All under search filter must select only 2 visible tracks, got "${app.els('selectionCountLabel').textContent}"`
  );

  // Batch delete -> Unit 2 must survive!
  app.els('btnBatchDeleteTracks').click();
  await app.flush(50);

  const remaining = await app.db.listAllTracks();
  assert.deepEqual(
    remaining.map((t) => t.id),
    [t3.id],
    'Hidden track "Unit 2 - Review" MUST NOT be deleted when deleting search-filtered selection'
  );
  assert.ok(t1.id && t2.id);

  // Clear search filter before testing pruning on the remaining track
  app.els('trackSearchInput').value = '';
  app.els('trackSearchInput').dispatchEvent({ type: 'input' });

  // Also test pruning: select remaining track, then type non-matching filter -> selection must drop to 0
  app.els('menuToggleSelect').click();
  app.els('btnSelectAllTracks').click();
  assert.equal(app.els('selectionCountLabel').textContent, '1曲を選択');

  app.els('trackSearchInput').value = 'NoMatchXYZ';
  app.els('trackSearchInput').dispatchEvent({ type: 'input' });
  assert.equal(
    app.els('selectionCountLabel').textContent,
    '0曲を選択',
    'Narrowing search filter must prune hidden tracks from selection'
  );
  app.els('btnBatchDeleteTracks').click();
  await app.flush(40);
  const stillThere = await app.db.listAllTracks();
  assert.equal(stillThere.length, 1, 'Hidden previously-selected track must not be deleted');
});

test('Issue #17: reduced-motion skips animationend listener accumulation and manual theme syncs meta theme-color', async () => {
  const app = await mountAppForTest({ reducedMotion: true });
  const skipBackBtn = app.els('btnSkipBack');

  for (let i = 0; i < 5; i += 1) {
    skipBackBtn.click();
  }
  assert.equal(
    skipBackBtn.listenerCount('animationend'),
    0,
    `Under prefers-reduced-motion, animationend listeners must not accumulate (got ${skipBackBtn.listenerCount('animationend')})`
  );
  assert.equal(
    skipBackBtn.classList.contains('is-kick-back'),
    false,
    'Under prefers-reduced-motion, animation class must not stick'
  );

  // Manual theme switches must sync meta[name="theme-color"] and colorScheme
  const darkBtn = app.doc.querySelector('[data-theme-opt="dark"]');
  const lightBtn = app.doc.querySelector('[data-theme-opt="light"]');
  const autoBtn = app.doc.querySelector('[data-theme-opt="auto"]');

  darkBtn.click();
  await app.flush(30);
  assert.equal(app.metaThemeLight.getAttribute('content'), '#121210');
  assert.equal(app.metaThemeDark.getAttribute('content'), '#121210');
  assert.equal(app.doc.documentElement.style.colorScheme, 'dark');

  lightBtn.click();
  await app.flush(30);
  assert.equal(app.metaThemeLight.getAttribute('content'), '#f5f2eb');
  assert.equal(app.metaThemeDark.getAttribute('content'), '#f5f2eb');
  assert.equal(app.doc.documentElement.style.colorScheme, 'light');

  autoBtn.click();
  await app.flush(30);
  assert.equal(app.metaThemeLight.getAttribute('content'), '#f5f2eb');
  assert.equal(app.metaThemeDark.getAttribute('content'), '#121210');
});

test('Issue #17: CSS includes color-mix fallback, webkit search-cancel hide, and reduced-motion eqPulse guard', async () => {
  const { readFile } = await import('node:fs/promises');
  const css = await readFile(new URL('../styles/main.css', import.meta.url), 'utf8');

  assert.match(
    css,
    /\.mini-player\s*\{[^}]*background:\s*var\(--bg-elevated\);\s*background:\s*color-mix\(/s,
    '.mini-player must declare solid fallback background before color-mix()'
  );
  assert.match(
    css,
    /\.tab-bar\s*\{[^}]*background:\s*var\(--bg-elevated\);\s*background:\s*color-mix\(/s,
    '.tab-bar must declare solid fallback background before color-mix()'
  );
  assert.match(
    css,
    /\.search-input::-webkit-search-cancel-button/,
    'CSS must suppress native WebKit search cancel button to avoid double clear buttons'
  );
  assert.match(
    css,
    /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*\.studio-dial\.is-playing\s+\.dial-bar/,
    'prefers-reduced-motion block must stop .studio-dial.is-playing .dial-bar eqPulse animation'
  );
});


