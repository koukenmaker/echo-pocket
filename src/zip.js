/**
 * Zero-dependency, low-memory streaming ZIP extractor for audio archives.
 *
 * - Reads only EOCD + Central Directory + one entry slice at a time so large
 *   textbook ZIPs (hundreds of MB) don't exhaust iPhone Safari memory.
 * - Supports STORE (method 0) and DEFLATE (method 8 via native DecompressionStream).
 * - Supports ZIP64 archives.
 * - Correctly decodes UTF-8 and Japanese Shift_JIS (CP932) filenames.
 * - Ignores macOS junk (__MACOSX/, ._* AppleDouble files) and non-audio files.
 */

import { compareNatural, inferAudioMimeType, isSupportedAudioFile } from './utils.js';

const SIG_LOCAL_FILE = 0x04034b50;
const SIG_CENTRAL_DIR = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;
const SIG_ZIP64_EOCD = 0x06064b50;

const utf8Strict = new TextDecoder('utf-8', { fatal: true });
const utf8Loose = new TextDecoder('utf-8');
let shiftJisDecoder = null;
try {
  shiftJisDecoder = new TextDecoder('shift_jis');
} catch {
  shiftJisDecoder = null;
}

function decodeZipFilename(bytes, isUtf8Flag) {
  if (isUtf8Flag) {
    return utf8Loose.decode(bytes);
  }
  try {
    return utf8Strict.decode(bytes);
  } catch {
    if (shiftJisDecoder) {
      return shiftJisDecoder.decode(bytes);
    }
    return utf8Loose.decode(bytes);
  }
}

function shouldSkipPath(rawPath) {
  if (!rawPath || rawPath.endsWith('/')) return true;
  const normalized = rawPath.replace(/\\/g, '/');
  const parts = normalized.split('/').filter(Boolean);
  if (parts.length === 0) return true;
  if (parts.some((p) => p === '__MACOSX')) return true;
  const base = parts[parts.length - 1];
  if (base.startsWith('._') || base === '.DS_Store' || base === 'Thumbs.db') {
    return true;
  }
  return false;
}

function parseZip64Extra(view, extraOffset, extraLen, values) {
  let pos = extraOffset;
  const end = extraOffset + extraLen;
  while (pos + 4 <= end) {
    const headerId = view.getUint16(pos, true);
    const dataSize = view.getUint16(pos + 2, true);
    pos += 4;
    if (headerId === 0x0001) {
      let fieldPos = pos;
      const fieldEnd = Math.min(pos + dataSize, end);
      if (values.uncompressedSize === 0xffffffff && fieldPos + 8 <= fieldEnd) {
        values.uncompressedSize = Number(view.getBigUint64(fieldPos, true));
        fieldPos += 8;
      }
      if (values.compressedSize === 0xffffffff && fieldPos + 8 <= fieldEnd) {
        values.compressedSize = Number(view.getBigUint64(fieldPos, true));
        fieldPos += 8;
      }
      if (values.localHeaderOffset === 0xffffffff && fieldPos + 8 <= fieldEnd) {
        values.localHeaderOffset = Number(view.getBigUint64(fieldPos, true));
      }
      break;
    }
    pos += dataSize;
  }
}

/**
 * Inspect a ZIP Blob/File and list supported audio entries (sorted naturally).
 */
export async function listZipAudioEntries(zipBlob) {
  if (!zipBlob || zipBlob.size < 22) {
    throw new Error('有効なZIPファイルではありません。');
  }

  const tailSize = Math.min(zipBlob.size, 65557);
  const tailOffsetInFile = zipBlob.size - tailSize;
  const tailBuf = await zipBlob.slice(tailOffsetInFile, zipBlob.size).arrayBuffer();
  const tailView = new DataView(tailBuf);

  let eocdPos = -1;
  for (let i = tailView.byteLength - 22; i >= 0; i -= 1) {
    if (tailView.getUint32(i, true) === SIG_EOCD) {
      const commentLen = tailView.getUint16(i + 20, true);
      if (i + 22 + commentLen === tailView.byteLength) {
        eocdPos = i;
        break;
      }
    }
  }

  if (eocdPos === -1) {
    throw new Error('ZIPのディレクトリ情報が見つかりませんでした。');
  }

  let cdSize = tailView.getUint32(eocdPos + 12, true);
  let cdOffset = tailView.getUint32(eocdPos + 16, true);
  let totalEntries = tailView.getUint16(eocdPos + 10, true);

  // Check for ZIP64 End of Central Directory Locator right before EOCD
  if (
    (cdSize === 0xffffffff || cdOffset === 0xffffffff || totalEntries === 0xffff) &&
    eocdPos >= 20 &&
    tailView.getUint32(eocdPos - 20, true) === SIG_ZIP64_LOCATOR
  ) {
    const zip64EocdOffset = Number(tailView.getBigUint64(eocdPos - 12, true));
    if (zip64EocdOffset >= 0 && zip64EocdOffset + 56 <= zipBlob.size) {
      const z64Buf = await zipBlob.slice(zip64EocdOffset, zip64EocdOffset + 56).arrayBuffer();
      const z64View = new DataView(z64Buf);
      if (z64View.getUint32(0, true) === SIG_ZIP64_EOCD) {
        totalEntries = Number(z64View.getBigUint64(32, true));
        cdSize = Number(z64View.getBigUint64(40, true));
        cdOffset = Number(z64View.getBigUint64(48, true));
      }
    }
  }

  if (cdOffset + cdSize > zipBlob.size) {
    throw new Error('ZIPファイルが破損しているか不完全です。');
  }

  const cdBuf = await zipBlob.slice(cdOffset, cdOffset + cdSize).arrayBuffer();
  const cdView = new DataView(cdBuf);
  const cdBytes = new Uint8Array(cdBuf);

  const entries = [];
  let skippedEncrypted = 0;
  let skippedUnsupportedMethod = 0;
  let offset = 0;

  while (offset + 46 <= cdView.byteLength) {
    if (cdView.getUint32(offset, true) !== SIG_CENTRAL_DIR) {
      break;
    }

    const flags = cdView.getUint16(offset + 8, true);
    const compression = cdView.getUint16(offset + 10, true);
    const values = {
      compressedSize: cdView.getUint32(offset + 20, true),
      uncompressedSize: cdView.getUint32(offset + 24, true),
      localHeaderOffset: cdView.getUint32(offset + 42, true),
    };

    const nameLen = cdView.getUint16(offset + 28, true);
    const extraLen = cdView.getUint16(offset + 30, true);
    const commentLen = cdView.getUint16(offset + 32, true);

    const nameBytes = cdBytes.subarray(offset + 46, offset + 46 + nameLen);
    const isUtf8 = (flags & 0x0800) !== 0;
    const rawPath = decodeZipFilename(nameBytes, isUtf8);

    if (
      values.compressedSize === 0xffffffff ||
      values.uncompressedSize === 0xffffffff ||
      values.localHeaderOffset === 0xffffffff
    ) {
      parseZip64Extra(cdView, offset + 46 + nameLen, extraLen, values);
    }

    offset += 46 + nameLen + extraLen + commentLen;

    if (shouldSkipPath(rawPath)) continue;
    if (!isSupportedAudioFile(rawPath)) continue;

    if ((flags & 0x0001) !== 0) {
      skippedEncrypted += 1;
      continue;
    }
    if (compression !== 0 && compression !== 8) {
      skippedUnsupportedMethod += 1;
      continue;
    }

    const normalizedPath = rawPath.replace(/\\/g, '/');
    const fileName = normalizedPath.split('/').pop();

    entries.push({
      path: normalizedPath,
      fileName,
      compression,
      compressedSize: values.compressedSize,
      uncompressedSize: values.uncompressedSize,
      localHeaderOffset: values.localHeaderOffset,
      mimeType: inferAudioMimeType(fileName),
    });
  }

  entries.sort((a, b) => compareNatural(a.path, b.path));

  return {
    entries,
    totalEntries,
    skippedEncrypted,
    skippedUnsupportedMethod,
  };
}

/**
 * Extract a single entry from a ZIP Blob into a typed audio Blob.
 */
export async function extractZipEntryBlob(zipBlob, entry) {
  const lhBuf = await zipBlob
    .slice(entry.localHeaderOffset, entry.localHeaderOffset + 30)
    .arrayBuffer();
  const lhView = new DataView(lhBuf);

  if (lhView.byteLength < 30 || lhView.getUint32(0, true) !== SIG_LOCAL_FILE) {
    throw new Error(`ZIPエントリ「${entry.fileName}」の読み込みに失敗しました。`);
  }

  const localNameLen = lhView.getUint16(26, true);
  const localExtraLen = lhView.getUint16(28, true);
  const dataStart = entry.localHeaderOffset + 30 + localNameLen + localExtraLen;
  const dataEnd = dataStart + entry.compressedSize;

  if (dataEnd > zipBlob.size) {
    throw new Error(`ZIPエントリ「${entry.fileName}」のデータが不完全です。`);
  }

  const compressedSlice = zipBlob.slice(dataStart, dataEnd, entry.mimeType);

  if (entry.compression === 0) {
    // STORE: no decompression needed, zero-copy slice!
    return compressedSlice;
  }

  if (entry.compression === 8) {
    if (typeof DecompressionStream !== 'function') {
      throw new Error('このブラウザはZIP解凍（DecompressionStream）に対応していません。');
    }
    const ds = new DecompressionStream('deflate-raw');
    const decompressedStream = compressedSlice.stream().pipeThrough(ds);
    const rawBlob = await new Response(decompressedStream).blob();
    return rawBlob.slice(0, rawBlob.size, entry.mimeType);
  }

  throw new Error(`未対応の圧縮方式です (${entry.compression})`);
}

/**
 * Group extracted ZIP audio entries by their folder path segments so nested
 * directories inside a ZIP are reproduced faithfully without redundant wrapping.
 *
 * Returns an array of `{ folderSegments: string[], entries: Entry[] }` sorted naturally.
 */
export function groupZipEntriesByFolder(entries, fallbackRootName) {
  if (!entries || entries.length === 0) return [];
  const rootName = (fallbackRootName || '新しいフォルダ').trim();

  // Check if all entries share a single top-level directory inside the ZIP
  const topSegments = new Set(
    entries.map((e) => {
      const parts = e.path.split('/').filter(Boolean);
      return parts.length > 1 ? parts[0] : '';
    })
  );
  const hasSingleWrapperDir = topSegments.size === 1 && !topSegments.has('');

  const groups = new Map();

  for (const entry of entries) {
    const parts = entry.path.split('/').filter(Boolean);
    const dirParts = parts.slice(0, -1);

    let folderSegments;
    if (dirParts.length === 0) {
      folderSegments = [rootName];
    } else if (hasSingleWrapperDir) {
      // Keep the ZIP's own wrapper directory structure cleanly without double nesting
      folderSegments = dirParts;
    } else {
      folderSegments = [rootName, ...dirParts];
    }

    const key = folderSegments.join('\0');
    if (!groups.has(key)) {
      groups.set(key, { folderSegments, entries: [] });
    }
    groups.get(key).entries.push(entry);
  }

  return Array.from(groups.values()).sort((a, b) =>
    compareNatural(a.folderSegments.join('/'), b.folderSegments.join('/'))
  );
}
