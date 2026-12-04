/**
 * Pure HTTP Byte-Range parser (RFC 9110) used to serve offline audio chunks
 * with 206 Partial Content so iOS Safari AVFoundation handles seeking,
 * duration detection, and 5-second skip reliably.
 *
 * Keep logic identical to the embedded parser in sw.js (classic SW).
 */

/**
 * Parse an HTTP Range header against a resource of `totalSize` bytes.
 *
 * Returns:
 * - { type: 'full' } if no Range header was supplied
 * - { type: 'partial', start, end, length, total: totalSize } if valid
 * - { type: 'unsatisfiable', total: totalSize } if invalid/out-of-bounds (HTTP 416)
 */
export function parseByteRange(rangeHeader, totalSize) {
  if (!Number.isFinite(totalSize) || totalSize < 0) {
    return { type: 'unsatisfiable', total: 0 };
  }
  if (!rangeHeader || typeof rangeHeader !== 'string') {
    return { type: 'full' };
  }

  const trimmed = rangeHeader.trim();
  if (!trimmed.toLowerCase().startsWith('bytes=')) {
    return { type: 'unsatisfiable', total: totalSize };
  }

  // Only single range is needed for HTML5 media streaming; take first spec
  const firstRange = trimmed.slice(6).split(',')[0].trim();
  const match = /^(\d*)-(\d*)$/.exec(firstRange);
  if (!match) {
    return { type: 'unsatisfiable', total: totalSize };
  }

  const [, startStr, endStr] = match;
  if (startStr === '' && endStr === '') {
    return { type: 'unsatisfiable', total: totalSize };
  }
  if (totalSize === 0) {
    return { type: 'unsatisfiable', total: 0 };
  }

  let start;
  let end;

  if (startStr === '') {
    // Suffix byte-range: bytes=-N (last N bytes)
    const suffixLength = Number.parseInt(endStr, 10);
    if (!Number.isFinite(suffixLength) || suffixLength <= 0) {
      return { type: 'unsatisfiable', total: totalSize };
    }
    start = Math.max(0, totalSize - suffixLength);
    end = totalSize - 1;
  } else {
    start = Number.parseInt(startStr, 10);
    if (!Number.isFinite(start) || start < 0 || start >= totalSize) {
      return { type: 'unsatisfiable', total: totalSize };
    }
    if (endStr === '') {
      end = totalSize - 1;
    } else {
      end = Number.parseInt(endStr, 10);
      if (!Number.isFinite(end) || end < start) {
        return { type: 'unsatisfiable', total: totalSize };
      }
      end = Math.min(end, totalSize - 1);
    }
  }

  return {
    type: 'partial',
    start,
    end,
    length: end - start + 1,
    total: totalSize,
  };
}

/**
 * Extract the track ID from a Service Worker offline audio pathname:
 * e.g. "/echo-pocket/__offline_audio__/trk_12345.mp3" -> "trk_12345"
 */
export function extractOfflineTrackId(pathname) {
  if (!pathname || typeof pathname !== 'string') return null;
  const marker = '/__offline_audio__/';
  const idx = pathname.indexOf(marker);
  if (idx === -1) return null;
  let segment = pathname.slice(idx + marker.length);
  if (!segment || segment.includes('/')) return null;
  try {
    segment = decodeURIComponent(segment);
  } catch {
    return null;
  }
  const dotIdx = segment.lastIndexOf('.');
  if (dotIdx > 0) {
    segment = segment.slice(0, dotIdx);
  }
  return segment || null;
}
