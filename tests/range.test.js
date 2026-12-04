import test from 'node:test';
import assert from 'node:assert/strict';
import { extractOfflineTrackId, parseByteRange } from '../src/range.js';

test('parseByteRange handles full request when no Range header', () => {
  assert.deepEqual(parseByteRange(null, 1000), { type: 'full' });
});

test('parseByteRange handles iOS AVFoundation probe bytes=0-1', () => {
  assert.deepEqual(parseByteRange('bytes=0-1', 5000), {
    type: 'partial',
    start: 0,
    end: 1,
    length: 2,
    total: 5000,
  });
});

test('parseByteRange handles open-ended ranges bytes=1024-', () => {
  assert.deepEqual(parseByteRange('bytes=1024-', 4096), {
    type: 'partial',
    start: 1024,
    end: 4095,
    length: 3072,
    total: 4096,
  });
});

test('parseByteRange clamps end to totalSize - 1 and supports suffix ranges', () => {
  assert.deepEqual(parseByteRange('bytes=900-9999', 1000), {
    type: 'partial',
    start: 900,
    end: 999,
    length: 100,
    total: 1000,
  });
  assert.deepEqual(parseByteRange('bytes=-200', 1000), {
    type: 'partial',
    start: 800,
    end: 999,
    length: 200,
    total: 1000,
  });
});

test('parseByteRange rejects invalid or out-of-bounds ranges with unsatisfiable', () => {
  assert.equal(parseByteRange('bytes=1000-1200', 1000).type, 'unsatisfiable');
  assert.equal(parseByteRange('bytes=500-200', 1000).type, 'unsatisfiable');
  assert.equal(parseByteRange('items=0-5', 1000).type, 'unsatisfiable');
  assert.equal(parseByteRange('bytes=-', 1000).type, 'unsatisfiable');
});

test('extractOfflineTrackId extracts ID cleanly from subpath or root URLs', () => {
  assert.equal(extractOfflineTrackId('/echo-pocket/__offline_audio__/trk_abc123.mp3'), 'trk_abc123');
  assert.equal(extractOfflineTrackId('/__offline_audio__/trk_xyz.m4a'), 'trk_xyz');
  assert.equal(extractOfflineTrackId('/echo-pocket/index.html'), null);
});
