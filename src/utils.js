/**
 * Utility helpers for EchoPocket:
 * - Natural sorting for textbook track names
 * - Audio extension & MIME type detection (vital for iOS File Providers & ZIPs)
 * - Time / byte formatting and safe ID generation
 */

export const AUDIO_MIME_BY_EXT = Object.freeze({
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.m4b': 'audio/mp4',
  '.mp4': 'audio/mp4',
  '.aac': 'audio/aac',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/opus',
  '.flac': 'audio/flac',
  '.webm': 'audio/webm',
  '.aif': 'audio/aiff',
  '.aiff': 'audio/aiff',
  '.caf': 'audio/x-caf',
});

const naturalCollator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: 'base',
});

/**
 * Natural sort comparator (e.g. "Track 2" comes before "Track 10").
 */
export function compareNatural(a, b) {
  return naturalCollator.compare(String(a ?? ''), String(b ?? ''));
}

/**
 * Extract lower-cased file extension including the leading dot, or ''.
 */
export function getFileExtension(filename) {
  if (!filename || typeof filename !== 'string') return '';
  const base = filename.split('/').pop().split('\\').pop();
  const dotIdx = base.lastIndexOf('.');
  if (dotIdx <= 0) return '';
  return base.slice(dotIdx).toLowerCase();
}

/**
 * Determine whether a filename/MIME represents a supported audio file.
 */
export function isSupportedAudioFile(filename, mimeType = '') {
  const ext = getFileExtension(filename);
  if (ext && Object.prototype.hasOwnProperty.call(AUDIO_MIME_BY_EXT, ext)) {
    return true;
  }
  if (typeof mimeType === 'string' && mimeType.toLowerCase().startsWith('audio/')) {
    return true;
  }
  return false;
}

/**
 * Determine whether a file is a ZIP archive.
 */
export function isZipFile(filename, mimeType = '') {
  const ext = getFileExtension(filename);
  if (ext === '.zip') return true;
  const mime = (mimeType || '').toLowerCase();
  return (
    mime === 'application/zip' ||
    mime === 'application/x-zip-compressed' ||
    mime === 'multipart/x-zip'
  );
}

/**
 * Infer a reliable audio MIME type from extension first (more accurate than
 * iOS File Providers / ZIP entries which often emit application/octet-stream).
 */
export function inferAudioMimeType(filename, fallbackMime = '') {
  const ext = getFileExtension(filename);
  if (ext && AUDIO_MIME_BY_EXT[ext]) {
    return AUDIO_MIME_BY_EXT[ext];
  }
  if (fallbackMime && fallbackMime.toLowerCase().startsWith('audio/')) {
    return fallbackMime;
  }
  return 'audio/mpeg';
}

/**
 * Return a clean display title from a filename or path (strips folders and extension).
 */
export function cleanTrackTitle(filename) {
  if (!filename || typeof filename !== 'string') return 'Untitled';
  const base = filename.split('/').pop().split('\\').pop().trim();
  const dotIdx = base.lastIndexOf('.');
  const stem = dotIdx > 0 ? base.slice(0, dotIdx) : base;
  return stem.replace(/_/g, ' ').replace(/\s+/g, ' ').trim() || base || 'Untitled';
}

/**
 * Clean playlist name from a ZIP filename.
 */
export function cleanPlaylistName(zipFilename) {
  return cleanTrackTitle(zipFilename) || '新しいプレイリスト';
}

/**
 * Format seconds into M:SS or H:MM:SS (with optional tenths for A-B fine tuning).
 */
export function formatTime(seconds, showTenths = false) {
  if (!Number.isFinite(seconds) || seconds < 0) {
    return showTenths ? '0:00.0' : '0:00';
  }
  if (showTenths) {
    const totalTenths = Math.round(seconds * 10);
    const tenths = totalTenths % 10;
    const totalSecs = Math.floor(totalTenths / 10);
    const hrs = Math.floor(totalSecs / 3600);
    const mins = Math.floor((totalSecs % 3600) / 60);
    const secs = totalSecs % 60;
    const s = String(secs).padStart(2, '0');
    if (hrs > 0) {
      return `${hrs}:${String(mins).padStart(2, '0')}:${s}.${tenths}`;
    }
    return `${mins}:${s}.${tenths}`;
  }

  const totalSecs = Math.floor(seconds);
  const hrs = Math.floor(totalSecs / 3600);
  const mins = Math.floor((totalSecs % 3600) / 60);
  const secs = totalSecs % 60;
  const s = String(secs).padStart(2, '0');
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${s}`;
  }
  return `${mins}:${s}`;
}

/**
 * Format byte counts cleanly (e.g. 12.4 MB).
 */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let val = bytes;
  let i = 0;
  while (val >= 1024 && i < units.length - 1) {
    val /= 1024;
    i += 1;
  }
  return `${val >= 100 || i === 0 ? Math.round(val) : val.toFixed(1)} ${units[i]}`;
}

/**
 * Generate a URL-safe unique ID.
 */
export function generateId(prefix = 'id') {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
  }
  const rand = Math.random().toString(36).slice(2, 12);
  const ts = Date.now().toString(36);
  return `${prefix}_${ts}${rand}`;
}

/**
 * Clamp a numeric value within [min, max].
 */
export function clamp(value, min, max) {
  if (!Number.isFinite(value)) return min;
  return Math.min(Math.max(value, min), max);
}

/**
 * Detect whether the app is running on iOS Safari outside standalone PWA mode.
 */
export function isIosNonStandalone() {
  if (typeof navigator === 'undefined' || typeof window === 'undefined') return false;
  const ua = navigator.userAgent || '';
  const isIOS = /iPhone|iPad|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isStandalone =
    window.matchMedia?.('(display-mode: standalone)')?.matches ||
    navigator.standalone === true;
  return isIOS && !isStandalone;
}
