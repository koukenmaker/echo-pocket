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

const MAX_CENTRAL_DIR_BYTES = 64 * 1024 * 1024; // 64 MB sanity cap for CD table
const MAX_ENTRY_UNCOMPRESSED_BYTES = 512 * 1024 * 1024; // 512 MB per audio entry cap
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

const utf8Strict = new TextDecoder('utf-8', { fatal: true });
const utf8Loose = new TextDecoder('utf-8');
let shiftJisDecoder = null;
try {
  shiftJisDecoder = new TextDecoder('shift_jis');
} catch {
  shiftJisDecoder = null;
}

function toSafeNumber(bigVal, errMessage) {
  if (bigVal < 0n || bigVal > MAX_SAFE_BIGINT) {
    throw new Error(errMessage || 'ZIPファイルが破損しているか不完全です。');
  }
  return Number(bigVal);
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

function sanitizeZipPathSegments(rawPath) {
  if (!rawPath || typeof rawPath !== 'string') return [];
  const normalized = rawPath.replace(/\0/g, '').replace(/\\/g, '/');
  const rawParts = normalized.split('/');
  const out = [];
  for (let i = 0; i < rawParts.length; i += 1) {
    const seg = rawParts[i].trim().normalize('NFC');
    if (!seg || seg === '.' || seg === '..') continue;
    if (i === 0 && /^[A-Za-z]:$/.test(seg)) continue;
    out.push(seg);
  }
  return out;
}

function shouldSkipPath(rawPath) {
  if (!rawPath || typeof rawPath !== 'string') return true;
  const normalized = rawPath.replace(/\0/g, '').replace(/\\/g, '/');
  if (normalized.endsWith('/')) return true;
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
  if (extraOffset < 0 || extraOffset > view.byteLength) return;
  let pos = extraOffset;
  const end = Math.min(extraOffset + extraLen, view.byteLength);
  while (pos + 4 <= end) {
    const headerId = view.getUint16(pos, true);
    const dataSize = view.getUint16(pos + 2, true);
    pos += 4;
    if (pos + dataSize > end) break;
    if (headerId === 0x0001) {
      let fieldPos = pos;
      const fieldEnd = pos + dataSize;
      if (values.uncompressedSize === 0xffffffff && fieldPos + 8 <= fieldEnd) {
        values.uncompressedSize = toSafeNumber(
          view.getBigUint64(fieldPos, true),
          'ZIP64エントリサイズが不正です。'
        );
        fieldPos += 8;
      }
      if (values.compressedSize === 0xffffffff && fieldPos + 8 <= fieldEnd) {
        values.compressedSize = toSafeNumber(
          view.getBigUint64(fieldPos, true),
          'ZIP64エントリサイズが不正です。'
        );
        fieldPos += 8;
      }
      if (values.localHeaderOffset === 0xffffffff && fieldPos + 8 <= fieldEnd) {
        values.localHeaderOffset = toSafeNumber(
          view.getBigUint64(fieldPos, true),
          'ZIP64エントリ位置が不正です。'
        );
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
  if (!zipBlob || !Number.isFinite(zipBlob.size) || zipBlob.size < 22) {
    throw new Error('有効なZIPファイルではありません。');
  }

  // 22B EOCD + up to 65535B comment + 20B ZIP64 EOCD Locator
  const tailSize = Math.min(zipBlob.size, 65577);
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
  const needsZip64 =
    cdSize === 0xffffffff || cdOffset === 0xffffffff || totalEntries === 0xffff;
  if (needsZip64) {
    let zip64Resolved = false;
    if (eocdPos >= 20 && tailView.getUint32(eocdPos - 20, true) === SIG_ZIP64_LOCATOR) {
      const zip64EocdOffset = toSafeNumber(
        tailView.getBigUint64(eocdPos - 12, true),
        'ZIP64のディレクトリ位置が不正です。'
      );
      if (zip64EocdOffset >= 0 && zip64EocdOffset + 56 <= zipBlob.size) {
        const z64Buf = await zipBlob.slice(zip64EocdOffset, zip64EocdOffset + 56).arrayBuffer();
        const z64View = new DataView(z64Buf);
        if (z64View.byteLength >= 56 && z64View.getUint32(0, true) === SIG_ZIP64_EOCD) {
          totalEntries = toSafeNumber(z64View.getBigUint64(32, true));
          cdSize = toSafeNumber(z64View.getBigUint64(40, true));
          cdOffset = toSafeNumber(z64View.getBigUint64(48, true));
          zip64Resolved = true;
        }
      }
    }
    if (!zip64Resolved) {
      throw new Error('ZIP64のディレクトリ情報が破損しているか不完全です。');
    }
  }

  if (
    !Number.isSafeInteger(cdOffset) ||
    !Number.isSafeInteger(cdSize) ||
    cdOffset < 0 ||
    cdSize < 0 ||
    cdOffset + cdSize > zipBlob.size
  ) {
    throw new Error('ZIPファイルが破損しているか不完全です。');
  }
  if (cdSize > MAX_CENTRAL_DIR_BYTES) {
    throw new Error('ZIPのディレクトリ情報が大きすぎるため読み込めませんでした。');
  }

  const cdBuf = await zipBlob.slice(cdOffset, cdOffset + cdSize).arrayBuffer();
  const cdView = new DataView(cdBuf);
  const cdBytes = new Uint8Array(cdBuf);

  const entries = [];
  let skippedEncrypted = 0;
  let skippedUnsupportedMethod = 0;
  let parsedRecords = 0;
  let offset = 0;

  while (offset + 46 <= cdView.byteLength) {
    if (cdView.getUint32(offset, true) !== SIG_CENTRAL_DIR) {
      if (parsedRecords === 0 && totalEntries > 0) {
        throw new Error('ZIPのディレクトリ情報が破損しています。');
      }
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
    const recordEnd = offset + 46 + nameLen + extraLen + commentLen;
    if (recordEnd > cdView.byteLength) {
      throw new Error('ZIPのディレクトリ情報が途中で切れています。');
    }

    const nameBytes = cdBytes.subarray(offset + 46, offset + 46 + nameLen);
    const isUtf8 = (flags & 0x0800) !== 0;
    const rawPath = decodeZipFilename(nameBytes, isUtf8);

    const hasZip64Sentinel =
      values.compressedSize === 0xffffffff ||
      values.uncompressedSize === 0xffffffff ||
      values.localHeaderOffset === 0xffffffff;
    if (hasZip64Sentinel) {
      parseZip64Extra(cdView, offset + 46 + nameLen, extraLen, values);
    }

    offset = recordEnd;
    parsedRecords += 1;

    if (shouldSkipPath(rawPath)) continue;
    if (!isSupportedAudioFile(rawPath)) continue;

    if (
      values.compressedSize === 0xffffffff ||
      values.uncompressedSize === 0xffffffff ||
      values.localHeaderOffset === 0xffffffff
    ) {
      throw new Error('ZIP64エントリ情報が不完全です。');
    }

    if ((flags & 0x0001) !== 0) {
      skippedEncrypted += 1;
      continue;
    }
    if (compression !== 0 && compression !== 8) {
      skippedUnsupportedMethod += 1;
      continue;
    }

    const cleanParts = sanitizeZipPathSegments(rawPath);
    if (cleanParts.length === 0) continue;
    const normalizedPath = cleanParts.join('/');
    const fileName = cleanParts[cleanParts.length - 1];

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
export async function extractZipEntryBlob(
  zipBlob,
  entry,
  { maxUncompressedBytes = MAX_ENTRY_UNCOMPRESSED_BYTES } = {}
) {
  if (
    !zipBlob ||
    !entry ||
    !Number.isSafeInteger(entry.localHeaderOffset) ||
    !Number.isSafeInteger(entry.compressedSize) ||
    entry.localHeaderOffset < 0 ||
    entry.compressedSize < 0 ||
    entry.localHeaderOffset + 30 > zipBlob.size
  ) {
    throw new Error(`ZIPエントリ「${entry?.fileName || ''}」のデータが不正です。`);
  }

  if (
    Number.isFinite(entry.uncompressedSize) &&
    entry.uncompressedSize > maxUncompressedBytes
  ) {
    throw new Error(`ZIPエントリ「${entry.fileName}」の展開サイズが上限を超えています。`);
  }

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

  if (dataStart < 0 || dataEnd < dataStart || dataEnd > zipBlob.size) {
    throw new Error(`ZIPエントリ「${entry.fileName}」のデータが不完全です。`);
  }

  const compressedSlice = zipBlob.slice(dataStart, dataEnd, entry.mimeType);

  if (entry.compression === 0) {
    if (entry.compressedSize > maxUncompressedBytes) {
      throw new Error(`ZIPエントリ「${entry.fileName}」の展開サイズが上限を超えています。`);
    }
    // STORE: no decompression needed, zero-copy slice!
    return compressedSlice;
  }

  if (entry.compression === 8) {
    if (typeof DecompressionStream !== 'function') {
      throw new Error('このブラウザはZIP解凍（DecompressionStream）に対応していません。');
    }
    const ds = new DecompressionStream('deflate-raw');
    let totalBytes = 0;
    const limiter = new TransformStream({
      transform(chunk, controller) {
        totalBytes += chunk.byteLength;
        if (totalBytes > maxUncompressedBytes) {
          controller.error(
            new Error(`ZIPエントリ「${entry.fileName}」の展開サイズが上限を超えています。`)
          );
          return;
        }
        controller.enqueue(chunk);
      },
    });
    const decompressedStream = compressedSlice.stream().pipeThrough(ds).pipeThrough(limiter);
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
  const rootName = String(fallbackRootName ?? '').trim().normalize('NFC') || '新しいフォルダ';

  const parsedEntries = entries
    .map((entry) => ({
      entry,
      parts: sanitizeZipPathSegments(entry?.path || ''),
    }))
    .filter((item) => item.parts.length > 0);

  if (parsedEntries.length === 0) return [];

  // Check if all entries share a single top-level directory inside the ZIP
  const topSegments = new Set(
    parsedEntries.map(({ parts }) => (parts.length > 1 ? parts[0] : ''))
  );
  const hasSingleWrapperDir = topSegments.size === 1 && !topSegments.has('');

  const groups = new Map();

  for (const { entry, parts } of parsedEntries) {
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

    const key = JSON.stringify(folderSegments);
    if (!groups.has(key)) {
      groups.set(key, { folderSegments, entries: [] });
    }
    groups.get(key).entries.push(entry);
  }

  return Array.from(groups.values()).sort((a, b) =>
    compareNatural(a.folderSegments.join('/'), b.folderSegments.join('/'))
  );
}
