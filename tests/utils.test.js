import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanPlaylistName,
  cleanTrackTitle,
  compareNatural,
  evaluateHorizontalSwipe,
  evaluateSwipeBackGesture,
  evaluateSwipeDownGesture,
  evaluateSwipeUpGesture,
  formatBytes,
  formatRelativeTime,
  formatTime,
  inferAudioMimeType,
  isSupportedAudioFile,
  isZipFile,
  pushHistoryEntry,
} from '../src/utils.js';

test('compareNatural sorts English textbook track numbers naturally', () => {
  const input = ['Track 10.mp3', 'Track 2.mp3', 'Track 1.mp3', 'Track 20.mp3', 'Track 3.mp3'];
  const sorted = [...input].sort(compareNatural);
  assert.deepEqual(sorted, [
    'Track 1.mp3',
    'Track 2.mp3',
    'Track 3.mp3',
    'Track 10.mp3',
    'Track 20.mp3',
  ]);
});

test('isSupportedAudioFile & inferAudioMimeType handle missing MIME from iOS File Providers', () => {
  assert.equal(isSupportedAudioFile('Unit01.M4A', 'application/octet-stream'), true);
  assert.equal(isSupportedAudioFile('lesson.mp3', ''), true);
  assert.equal(isSupportedAudioFile('notes.pdf', 'application/pdf'), false);
  assert.equal(inferAudioMimeType('track.m4a', 'application/octet-stream'), 'audio/mp4');
  assert.equal(inferAudioMimeType('track.mp3', ''), 'audio/mpeg');
  assert.equal(inferAudioMimeType('clip.wav', ''), 'audio/wav');
});

test('isZipFile detects zip by extension or MIME', () => {
  assert.equal(isZipFile('DUO3.0.ZIP', ''), true);
  assert.equal(isZipFile('archive', 'application/zip'), true);
  assert.equal(isZipFile('audio.mp3', 'audio/mpeg'), false);
});

test('cleanTrackTitle and cleanPlaylistName tidy filenames', () => {
  assert.equal(cleanTrackTitle('folder/01_Unit_One.mp3'), '01 Unit One');
  assert.equal(cleanPlaylistName('TOEIC_公式問題集_10.zip'), 'TOEIC 公式問題集 10');
});

test('formatTime handles minutes, hours, and tenths for A-B fine tuning', () => {
  assert.equal(formatTime(0), '0:00');
  assert.equal(formatTime(65.4), '1:05');
  assert.equal(formatTime(3661), '1:01:01');
  assert.equal(formatTime(12.45, true), '0:12.5');
});

test('formatBytes renders clean human-readable sizes', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(1024), '1.0 KB');
  assert.equal(formatBytes(15 * 1024 * 1024), '15.0 MB');
});

test('pushHistoryEntry deduplicates and caps recent playback history at 5 items', () => {
  let hist = [];
  for (let i = 1; i <= 7; i += 1) {
    hist = pushHistoryEntry(hist, `trk_${i}`, i * 1000, 5);
  }
  assert.deepEqual(
    hist.map((h) => h.trackId),
    ['trk_7', 'trk_6', 'trk_5', 'trk_4', 'trk_3']
  );

  // Re-playing an existing entry moves it to the top without duplicating
  hist = pushHistoryEntry(hist, 'trk_5', 9000, 5);
  assert.deepEqual(
    hist.map((h) => h.trackId),
    ['trk_5', 'trk_7', 'trk_6', 'trk_4', 'trk_3']
  );
  assert.equal(hist[0].playedAt, 9000);
});

test('formatRelativeTime produces concise Japanese relative labels', () => {
  const now = 1_700_000_000_000;
  assert.equal(formatRelativeTime(now - 20_000, now), 'たった今');
  assert.equal(formatRelativeTime(now - 5 * 60_000, now), '5分前');
  assert.equal(formatRelativeTime(now - 3 * 3600_000, now), '3時間前');
  assert.equal(formatRelativeTime(now - 2 * 86400_000, now), '2日前');
});

test('evaluateHorizontalSwipe & evaluateSwipeBackGesture handle left/right swipes and reject vertical scroll', () => {
  assert.equal(evaluateHorizontalSwipe({ dx: 84, dy: 12, durationMs: 320 }), 'right');
  assert.equal(evaluateHorizontalSwipe({ dx: -80, dy: 10, durationMs: 300 }), 'left');
  assert.equal(evaluateHorizontalSwipe({ dx: -48, dy: 6, durationMs: 150 }), 'left');
  assert.equal(evaluateHorizontalSwipe({ dx: 52, dy: 8, durationMs: 160 }), 'right');
  assert.equal(evaluateHorizontalSwipe({ dx: 42, dy: 5, durationMs: 420 }), null);
  assert.equal(evaluateHorizontalSwipe({ dx: 80, dy: 70, durationMs: 200 }), null);

  assert.equal(evaluateSwipeBackGesture({ dx: 84, dy: 12, durationMs: 320 }), true);
  assert.equal(evaluateSwipeBackGesture({ dx: 52, dy: 8, durationMs: 160 }), true);
  assert.equal(evaluateSwipeBackGesture({ dx: 48, dy: 5, durationMs: 420 }), false);
  assert.equal(evaluateSwipeBackGesture({ dx: 80, dy: 70, durationMs: 200 }), false);
  assert.equal(evaluateSwipeBackGesture({ dx: -100, dy: 0, durationMs: 150 }), false);
});

test('evaluateSwipeDownGesture & evaluateSwipeUpGesture handle vertical drags and reject horizontal gestures', () => {
  // Player swipe down -> Library
  assert.equal(evaluateSwipeDownGesture({ dx: 10, dy: 96, durationMs: 340 }), true);
  assert.equal(evaluateSwipeDownGesture({ dx: 8, dy: 54, durationMs: 160 }), true);
  assert.equal(evaluateSwipeDownGesture({ dx: 5, dy: 50, durationMs: 420 }), false);
  assert.equal(evaluateSwipeDownGesture({ dx: 80, dy: 90, durationMs: 200 }), false);
  assert.equal(evaluateSwipeDownGesture({ dx: 0, dy: -100, durationMs: 150 }), false);

  // Mini-player swipe up -> Player
  assert.equal(evaluateSwipeUpGesture({ dx: 4, dy: -46, durationMs: 280 }), true);
  assert.equal(evaluateSwipeUpGesture({ dx: 6, dy: -28, durationMs: 140 }), true);
  assert.equal(evaluateSwipeUpGesture({ dx: 4, dy: -24, durationMs: 400 }), false);
  assert.equal(evaluateSwipeUpGesture({ dx: 40, dy: -42, durationMs: 180 }), false);
  assert.equal(evaluateSwipeUpGesture({ dx: 0, dy: 60, durationMs: 180 }), false);
});
