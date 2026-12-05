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
