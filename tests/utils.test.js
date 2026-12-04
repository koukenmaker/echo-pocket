import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanPlaylistName,
  cleanTrackTitle,
  compareNatural,
  formatBytes,
  formatTime,
  inferAudioMimeType,
  isSupportedAudioFile,
  isZipFile,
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
