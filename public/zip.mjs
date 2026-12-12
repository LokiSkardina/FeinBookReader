// Shared by the folder scanner (file handles) and EPUB reader (in-memory bytes).
export const maxBookSize = 64 * 1024 * 1024;
export const maxEpubBlocks = 200_000;
export const zipTailSize = 22 + 65535;
const utf8 = new TextDecoder('utf-8', { fatal: true });
const legacyZipName = new TextDecoder('ibm866');

function view(bytes) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export function directoryInfo(tail, tailOffset) {
  const data = view(tail);
  for (let end = tail.length - 22; end >= 0; end--) {
    if (data.getUint32(end, true) !== 0x06054b50 || end + 22 + data.getUint16(end + 20, true) !== tail.length) continue;
    const count = data.getUint16(end + 10, true);
    const length = data.getUint32(end + 12, true);
    const offset = data.getUint32(end + 16, true);
    if (data.getUint32(end + 4, true) || count !== data.getUint16(end + 8, true) ||
        count === 0xffff || length > 16 * 1024 * 1024 || offset + length > tailOffset + end) break;
    return { count, length, offset };
  }
  throw new Error('Unsupported or incomplete ZIP archive.');
}

export function* zipEntries(records, { count, offset: directoryOffset }, includeAll = false) {
  const data = view(records);
  let position = 0;
  for (let index = 0; index < count; index++) {
    const start = position;
    if (start + 46 > records.length || data.getUint32(start, true) !== 0x02014b50) throw new Error('Invalid ZIP directory.');
    const length = data.getUint16(start + 28, true);
    position += 46 + length + data.getUint16(start + 30, true) + data.getUint16(start + 32, true);
    if (position > records.length) throw new Error('Invalid ZIP directory.');
    const name = records.subarray(start + 46, start + 46 + length);
    let path;
    try {
      path = utf8.decode(name);
    } catch {
      path = legacyZipName.decode(name);
    }
    path = path.replaceAll('\\', '/');
    if (!includeAll && (path.endsWith('/') || path.startsWith('__MACOSX/'))) continue;
    const flags = data.getUint16(start + 8, true);
    const method = data.getUint16(start + 10, true);
    const checksum = data.getUint32(start + 16, true);
    const compressedSize = data.getUint32(start + 20, true);
    const size = data.getUint32(start + 24, true);
    const offset = data.getUint32(start + 42, true);
    let reason = '';
    if (flags & 1) reason = 'Password-protected ZIP entry.';
    else if (method !== 0 && method !== 8) reason = 'Unsupported ZIP compression.';
    else if (compressedSize > maxBookSize + 1024 * 1024 || offset + 30 + compressedSize > directoryOffset) {
      reason = 'Damaged ZIP entry.';
    }
    yield { path, index, method, checksum, compressedSize, size, offset, directoryOffset, reason, start, end: position };
  }
}

export function dataOffset(header, entry) {
  const data = view(header);
  if (data.getUint32(0, true) !== 0x04034b50) throw new Error('Invalid ZIP entry.');
  const offset = entry.offset + 30 + data.getUint16(26, true) + data.getUint16(28, true);
  if (offset + entry.compressedSize > entry.directoryOffset) throw new Error('Invalid ZIP entry.');
  return offset;
}
