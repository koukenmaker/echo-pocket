import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import {
  extractZipEntryBlob,
  groupZipEntriesByFolder,
  listZipAudioEntries,
} from '../src/zip.js';

/**
 * Minimal ZIP builder for tests supporting STORE (0), DEFLATE (8),
 * UTF-8 flag, and raw filename bytes (e.g. Shift_JIS).
 */
function buildTestZip(items) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const item of items) {
    const nameBytes = item.nameBytes ?? Buffer.from(item.name, 'utf-8');
    const rawData = Buffer.from(item.data);
    const method = item.method ?? 0;
    const compData = method === 8 ? zlib.deflateRawSync(rawData) : rawData;
    const flags = item.utf8 === false ? 0 : 0x0800;

    // Local file header (30 bytes + name)
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(flags, 6);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(0, 14); // crc32 unused by extractor
    lh.writeUInt32LE(compData.length, 18);
    lh.writeUInt32LE(rawData.length, 22);
    lh.writeUInt16LE(nameBytes.length, 26);
    lh.writeUInt16LE(0, 28);

    localParts.push(lh, nameBytes, compData);

    // Central directory header (46 bytes + name)
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(flags, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(0, 16);
    cd.writeUInt32LE(compData.length, 20);
    cd.writeUInt32LE(rawData.length, 24);
    cd.writeUInt16LE(nameBytes.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt32LE(offset, 42);

    cdParts.push(cd, nameBytes);
    offset += lh.length + nameBytes.length + compData.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(items.length, 8);
  eocd.writeUInt16LE(items.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return new Blob([Buffer.concat([...localParts, cdBuf, eocd])], { type: 'application/zip' });
}

test('listZipAudioEntries & extractZipEntryBlob extract STORE & DEFLATE, filter junk, and natural-sort', async () => {
  // Shift_JIS bytes for "英語_1.mp3": 英語 = 0x89 0x70 0x8C 0xEA
  const sjisName = Buffer.concat([
    Buffer.from([0x89, 0x70, 0x8c, 0xea]),
    Buffer.from('_1.mp3', 'ascii'),
  ]);

  const zipBlob = buildTestZip([
    { name: 'Book/', data: '' },
    { name: '__MACOSX/Book/._Track 1.mp3', data: 'junk' },
    { name: 'Book/readme.txt', data: 'ignore me' },
    { name: 'Book/Track 10.mp3', data: 'MP3-TEN-DEFLATED-CONTENT'.repeat(40), method: 8 },
    { name: 'Book/Track 2.m4a', data: 'M4A-TWO-STORED-CONTENT', method: 0 },
    { nameBytes: sjisName, utf8: false, data: 'SJIS-AUDIO-CONTENT', method: 8 },
  ]);

  const { entries } = await listZipAudioEntries(zipBlob);
  assert.equal(entries.length, 3);
  assert.deepEqual(
    entries.map((e) => e.fileName),
    ['Track 2.m4a', 'Track 10.mp3', '英語_1.mp3']
  );

  // Verify extracted contents & MIME types
  const blobTwo = await extractZipEntryBlob(zipBlob, entries[0]);
  assert.equal(blobTwo.type, 'audio/mp4');
  assert.equal(await blobTwo.text(), 'M4A-TWO-STORED-CONTENT');

  const blobTen = await extractZipEntryBlob(zipBlob, entries[1]);
  assert.equal(blobTen.type, 'audio/mpeg');
  assert.equal(await blobTen.text(), 'MP3-TEN-DEFLATED-CONTENT'.repeat(40));

  const blobSjis = await extractZipEntryBlob(zipBlob, entries[2]);
  assert.equal(blobSjis.type, 'audio/mpeg');
  assert.equal(await blobSjis.text(), 'SJIS-AUDIO-CONTENT');
});

test('groupZipEntriesByFolder preserves nested subfolders without redundant wrapper duplication', () => {
  // 1. Flat ZIP entries -> fallback root name
  const flat = groupZipEntriesByFolder(
    [{ path: '01.mp3' }, { path: '02.mp3' }],
    '英語のハノン'
  );
  assert.deepEqual(
    flat.map((g) => g.folderSegments),
    [['英語のハノン']]
  );

  // 2. Single wrapper with nested subfolders -> keeps wrapper + subfolders
  const wrapped = groupZipEntriesByFolder(
    [
      { path: 'ハノン上級/Unit 10/01.mp3' },
      { path: 'ハノン上級/Unit 2/01.mp3' },
    ],
    'ハノン上級'
  );
  assert.deepEqual(
    wrapped.map((g) => g.folderSegments),
    [
      ['ハノン上級', 'Unit 2'],
      ['ハノン上級', 'Unit 10'],
    ]
  );

  // 3. Multiple top-level dirs inside ZIP -> nests neatly under ZIP root name
  const multi = groupZipEntriesByFolder(
    [{ path: 'Disc 2/01.mp3' }, { path: 'Disc 1/01.mp3' }],
    '瞬間英作文'
  );
  assert.deepEqual(
    multi.map((g) => g.folderSegments),
    [
      ['瞬間英作文', 'Disc 1'],
      ['瞬間英作文', 'Disc 2'],
    ]
  );
});

test('Issue #8: listZipAudioEntries rejects truncated Central Directory entry with clean error instead of RangeError', async () => {
  // Craft a ZIP whose CD entry claims extraLen = 1000 beyond cdBuf length with ZIP64 sentinel
  const cd = Buffer.alloc(46 + 5);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt32LE(0xffffffff, 20); // triggers parseZip64Extra
  cd.writeUInt16LE(5, 28); // nameLen
  cd.writeUInt16LE(1000, 30); // extraLen way past cd.length
  cd.write('a.mp3', 46, 'ascii');

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(0, 16);
  eocd.writeUInt16LE(0, 20);

  const malformed = new Blob([Buffer.concat([cd, eocd])], { type: 'application/zip' });
  await assert.rejects(
    () => listZipAudioEntries(malformed),
    (err) => {
      assert.notEqual(err.name, 'RangeError', 'Must throw friendly corruption error, not DataView RangeError');
      assert.match(err.message, /破損|切れ|不完全/);
      return true;
    }
  );
});

test('Issue #8: extractZipEntryBlob rejects negative/NaN offsets and aborts oversized DEFLATE (ZIP bomb)', async () => {
  const bombContent = 'A'.repeat(200_000); // highly compressible -> ~250 bytes deflated
  const zipBlob = buildTestZip([{ name: 'bomb.mp3', data: bombContent, method: 8 }]);
  const { entries } = await listZipAudioEntries(zipBlob);
  assert.equal(entries.length, 1);

  // 1. Negative / NaN offset or size must throw instead of silently returning 0-byte blob
  await assert.rejects(
    () => extractZipEntryBlob(zipBlob, { ...entries[0], localHeaderOffset: -1 }),
    /不完全|不正|読み込み/
  );
  await assert.rejects(
    () => extractZipEntryBlob(zipBlob, { ...entries[0], compressedSize: Number.NaN }),
    /不完全|不正|読み込み/
  );

  // 2. Streaming DEFLATE limit aborts oversized decompression (both declared and forged small header)
  await assert.rejects(
    () => extractZipEntryBlob(zipBlob, entries[0], { maxUncompressedBytes: 32 * 1024 }),
    /上限/
  );
  await assert.rejects(
    () =>
      extractZipEntryBlob(
        zipBlob,
        { ...entries[0], uncompressedSize: 100 },
        { maxUncompressedBytes: 32 * 1024 }
      ),
    /上限/
  );
});

test('Issue #8: groupZipEntriesByFolder sanitizes ./, ../, whitespace fallback, and normalizes NFD/NFC', () => {
  // 1. ./ prefix (common from `zip -r book.zip .`) must NOT create a literal "." folder
  const dotPrefixed = groupZipEntriesByFolder(
    [{ path: './01.mp3' }, { path: './Unit 1/02.mp3' }],
    'ハノン'
  );
  assert.deepEqual(
    dotPrefixed.map((g) => g.folderSegments),
    [['ハノン'], ['ハノン', 'Unit 1']]
  );

  // 2. ../ traversal segments and whitespace-only fallbackRootName must be sanitized
  const traversal = groupZipEntriesByFolder(
    [{ path: '../../Unit 1/01.mp3' }],
    '   '
  );
  assert.deepEqual(
    traversal.map((g) => g.folderSegments),
    [['Unit 1']]
  );
  const flatBlank = groupZipEntriesByFolder([{ path: '01.mp3' }], '   ');
  assert.deepEqual(
    flatBlank.map((g) => g.folderSegments),
    [['新しいフォルダ']]
  );

  // 3. macOS NFD ("か\u3099") and NFC ("が") folder names must merge into one NFC group
  const nfd = '英語か\u3099くしゅう/01.mp3';
  const nfc = '英語がくしゅう/02.mp3';
  const merged = groupZipEntriesByFolder([{ path: nfd }, { path: nfc }], 'Book');
  assert.equal(merged.length, 1, 'NFD and NFC identical folder names must merge');
  assert.deepEqual(merged[0].folderSegments, ['英語がくしゅう']);
});

