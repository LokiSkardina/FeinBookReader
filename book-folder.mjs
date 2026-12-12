import { createHash, randomUUID } from 'node:crypto';
import { lstat, open, readdir, realpath, rename, rm, stat, unlink } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import * as zlib from 'node:zlib';
import { dataOffset, directoryInfo, maxBookSize, zipEntries, zipTailSize } from './public/zip.mjs';

const bookFormats = new Set(['.txt', '.fb2', '.epub']);
const otherFormats = new Set(['.mobi', '.azw', '.azw3', '.pdf', '.djvu', '.rar', '.7z', '.gz', '.rtf', '.doc', '.docx']);
const ignoredFiles = new Set(['desktop.ini', 'thumbs.db']);
export { maxBookSize };
const inflateRaw = promisify(zlib.inflateRaw);

function sourceId(...parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export function validBookName(name, format) {
  const extension = extname(name).toLowerCase();
  return bookFormats.has(extension) && extension === '.' + format && name.length <= 255 &&
    !/^[. ]|[<>:"/\\|?*\x00-\x1f]/.test(name) &&
    !/^(con|prn|aux|nul|com[1-9]|lpt[1-9]) *\./i.test(name);
}

function isInside(directory, path) {
  const child = relative(directory, path);
  return child && child !== '..' && !child.startsWith('..' + sep) && !isAbsolute(child);
}

async function readBytes(file, offset, length) {
  const bytes = Buffer.alloc(length);
  let total = 0;
  while (total < length) {
    const { bytesRead } = await file.read(bytes, total, length - total, offset + total);
    if (!bytesRead) throw new Error('The file is incomplete.');
    total += bytesRead;
  }
  return bytes;
}

function unsupported(format) {
  return format ? `Unsupported format ${format.slice(1).toUpperCase()}.` : 'Unsupported file without an extension.';
}

function bookSizeIssue(size) {
  if (size === 0) return 'Empty file.';
  if (size > maxBookSize) return 'The book exceeds the 64 MiB import limit.';
  return '';
}

async function zipDirectory(file, size) {
  const start = Math.max(0, size - zipTailSize);
  const info = directoryInfo(await readBytes(file, start, size - start), start);
  const records = await readBytes(file, info.offset, info.length);
  return { info, records };
}

async function zipBooks(file, size) {
  const { info, records } = await zipDirectory(file, size);
  const books = [];
  const skipped = [];
  let files = 0;
  for (const entry of zipEntries(records, info, true)) {
    const { path, index } = entry;
    if (path.endsWith('/') && !entry.size) continue;
    files++;
    if (path.startsWith('__MACOSX/')) continue;
    const name = basename(path);
    const format = extname(name).toLowerCase();
    if (!bookFormats.has(format)) {
      if (otherFormats.has(format)) skipped.push({ name: path, index, reason: unsupported(format) });
      continue;
    }
    const reason = entry.reason || bookSizeIssue(entry.size);
    if (reason) skipped.push({ name: path, index, reason });
    else books.push({ ...entry, name });
  }
  return { books, skipped, shared: files > 1 };
}

async function copyRange(input, output, start, end) {
  while (start < end) {
    const bytes = await readBytes(input, start, Math.min(end - start, 1024 * 1024));
    await output.writeFile(bytes);
    start += bytes.length;
  }
}

// Keep the compressed bytes, names, attributes and comments of every other entry.
// Only ordinary, contiguous ZIP directories can be safely rewritten here.
async function copyWithoutMember(input, output, source) {
  const { info, records } = await zipDirectory(input, source.size);
  const entries = Array.from(zipEntries(records, info, true));
  const tailSize = source.size - info.offset - info.length;
  if (tailSize > zipTailSize) throw new Error('Unsupported ZIP directory.');
  const tail = await readBytes(input, info.offset + info.length, tailSize);
  const target = entries[source.member.index];
  const invalid = new Error('Cannot safely update this ZIP archive.');
  if (entries.at(-1)?.end !== records.length || tail.length < 22 || tail.readUInt32LE(0) !== 0x06054b50 ||
      tail.readUInt16LE(20) + 22 !== tail.length || target?.path !== source.member.path ||
      target.checksum !== source.member.checksum) throw invalid;

  // Central directory order can differ from the physical order of the entries.
  const sorted = [...entries].sort((a, b) => a.offset - b.offset);
  let stop;
  for (const [index, entry] of sorted.entries()) {
    const boundary = sorted[index + 1]?.offset ?? info.offset;
    const header = await readBytes(input, entry.offset, 30);
    const end = dataOffset(header, entry) + entry.compressedSize;
    if (end > boundary || records.readUInt16LE(entry.start + 34) !== 0) throw invalid;
    if (entry === target) {
      // A data descriptor, when present, follows the compressed data.
      if ((header.readUInt16LE(6) & 8) ? ![12, 16].includes(boundary - end) : boundary !== end) throw invalid;
      stop = boundary;
    }
  }

  const removed = stop - target.offset;
  await copyRange(input, output, 0, target.offset);
  await copyRange(input, output, stop, info.offset);
  for (const entry of entries) {
    if (entry.offset > target.offset) records.writeUInt32LE(entry.offset - removed, entry.start + 42);
  }
  tail.writeUInt16LE(info.count - 1, 8);
  tail.writeUInt16LE(info.count - 1, 10);
  tail.writeUInt32LE(info.length - (target.end - target.start), 12);
  tail.writeUInt32LE(info.offset - removed, 16);
  await output.writeFile(records.subarray(0, target.start));
  await output.writeFile(records.subarray(target.end));
  await output.writeFile(tail);
}

async function readZipBook(file, entry) {
  const offset = dataOffset(await readBytes(file, entry.offset, 30), entry);
  const compressed = await readBytes(file, offset, entry.compressedSize);
  const bytes = entry.method === 0 ? compressed : await inflateRaw(compressed, { maxOutputLength: entry.size });
  if (bytes.length !== entry.size || (zlib.crc32 && zlib.crc32(bytes) !== entry.checksum)) {
    throw new Error('The ZIP entry is damaged.');
  }
  return bytes;
}

function matchesFile(info, source) {
  return info.isFile() && info.size === source.size && info.mtimeMs === source.mtime;
}

export function createBookFolder(directory) {
  const archives = new Map();
  let sources = new Map();
  let scanPromise;

  async function withSource(source, action) {
    const path = await realpath(source.path);
    if (!isInside(directory, path)) throw new Error('The file is outside the books folder.');
    const file = await open(path, 'r');
    try {
      if (!matchesFile(await file.stat(), source)) throw new Error('The file changed during import.');
      const result = await action(file);
      if (!matchesFile(await file.stat(), source)) throw new Error('The file changed during import.');
      return result;
    } finally {
      await file.close();
    }
  }

  // The picker supplies bytes, never a path to read from the user's computer.
  // Reserve the destination exclusively, even if another program is copying books.
  async function store(file, format) {
    if (!validBookName(file.name, format) || await realpath(directory) !== directory) {
      throw new Error('Invalid destination in the books folder.');
    }
    const bytes = Buffer.from(await file.arrayBuffer());
    const extension = extname(file.name);
    const stem = file.name.slice(0, -extension.length);
    for (let number = 1; ; number++) {
      const suffix = number === 1 ? extension : ' (' + number + ')' + extension;
      const name = stem.slice(0, 255 - suffix.length) + suffix;
      const path = join(directory, name);
      let output;
      try {
        output = await open(path, 'wx');
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const info = await lstat(path);
        if (!info.isFile() || info.size !== bytes.length) continue;
        const existing = await withSource({ path, size: info.size, mtime: info.mtimeMs },
          input => readBytes(input, 0, info.size));
        if (existing.equals(bytes)) return sourceId(basename(await realpath(path)), info.size, info.mtimeMs);
        continue;
      }
      try {
        await output.writeFile(bytes);
        await output.close();
      } catch (error) {
        await output.close().catch(() => {});
        await rm(path, { force: true }).catch(() => {});
        throw error;
      }
      // On Windows the last write time is final only after the handle closes.
      const info = await stat(path);
      return sourceId(name, info.size, info.mtimeMs);
    }
  }

  async function scan() {
    const found = new Map();
    const skipped = [];
    const currentArchives = new Set();
    const folders = [directory];
    for (const folder of folders) {
      let entries;
      try {
        const path = await realpath(folder);
        if (path !== directory && !isInside(directory, path)) continue;
        entries = await readdir(path, { withFileTypes: true });
      } catch (error) {
        if (error.code === 'ENOENT') continue;
        throw error;
      }
      for (const entry of entries) {
        const path = join(folder, entry.name);
        if (entry.isDirectory()) {
          folders.push(path);
          continue;
        }
        if (!entry.isFile() || entry.name.startsWith('.') || ignoredFiles.has(entry.name.toLowerCase())) continue;
        const format = extname(entry.name).toLowerCase();
        const label = relative(directory, path).split(sep).join('/');
        const info = await lstat(path).catch(() => null);
        if (!info?.isFile()) continue;
        const source = { path, size: info.size, mtime: info.mtimeMs };
        const key = sourceId(relative(directory, path), source.size, source.mtime);
        if (format === '.zip') {
          try {
            currentArchives.add(path);
            let archive = archives.get(path);
            if (archive?.key !== key) {
              const contents = await withSource(source, file => zipBooks(file, source.size));
              archive = { key, ...contents };
              archives.set(path, archive);
            }
            if (!archive.books.length && !archive.skipped.length) {
              skipped.push({ id: key, name: label, reason: 'No TXT, FB2, or EPUB books in this ZIP.' });
            }
            for (const issue of archive.skipped) {
              skipped.push({ id: sourceId(key, issue.index), name: label + ' / ' + issue.name, reason: issue.reason });
            }
            for (const member of archive.books) {
              found.set(sourceId(key, member.index), { ...source, name: member.name, label: label + ' / ' + member.path, member, shared: archive.shared });
            }
          } catch {
            skipped.push({ id: key, name: label, reason: 'Could not open this ZIP. Check that the archive is valid and complete.' });
          }
        } else {
          const reason = bookFormats.has(format) ? bookSizeIssue(source.size) : unsupported(format);
          if (reason) skipped.push({ id: key, name: label, reason });
          else found.set(key, { ...source, name: entry.name, label });
        }
      }
    }
    for (const path of archives.keys()) {
      if (!currentArchives.has(path)) archives.delete(path);
    }
    sources = found;
    return { files: Array.from(found, ([id, { name, label }]) => ({ id, name, source: label })), skipped };
  }

  function describe(id) {
    const source = sources.get(id);
    return source && { id, name: source.name, source: source.label };
  }

  async function deletion(id) {
    const source = sources.get(id);
    if (!source || await realpath(source.path) !== source.path || !isInside(directory, source.path)) {
      throw new Error('Invalid book path.');
    }
    const info = await lstat(source.path);
    if (!matchesFile(info, source)) throw new Error('The book file has changed.');
    const token = sourceId(id, info.dev, info.ino, info.ctimeMs);
    const name = relative(directory, source.path).split(sep).join('/');
    return { token, name, member: source.shared ? source.member.path : null };
  }

  // Prepare a replacement next to a shared archive. Do not touch the live file
  // until the catalog has been saved and the confirmation still matches it.
  async function prepareRemoval(id, token) {
    const source = sources.get(id);
    const verify = async () => {
      if ((await deletion(id)).token !== token) throw new Error('The book file has changed.');
    };
    await verify();
    let temporary;
    const replacements = new Map();
    const discard = async () => {
      if (temporary) await rm(temporary, { force: true });
    };
    if (source.shared) {
      temporary = join(dirname(source.path), '.' + randomUUID() + '.tmp');
      const output = await open(temporary, 'wx');
      try {
        try {
          await withSource(source, file => copyWithoutMember(file, output, source));
          await output.sync();
        } finally {
          await output.close();
        }
        const info = await stat(temporary);
        const key = sourceId(relative(directory, source.path), info.size, info.mtimeMs);
        for (const [otherId, other] of sources) {
          if (other.path !== source.path || otherId === id) continue;
          const index = other.member.index;
          replacements.set(otherId, sourceId(key, index > source.member.index ? index - 1 : index));
        }
      } catch (error) {
        await discard();
        throw error;
      }
    }
    return {
      replacements,
      discard,
      async commit() {
        await verify();
        if (temporary) await rename(temporary, source.path);
        else await unlink(source.path);
        archives.delete(source.path);
        sources.delete(id);
        for (const oldId of replacements.keys()) sources.delete(oldId);
      },
    };
  }

  return {
    store,
    describe,
    async available(id) {
      const source = sources.get(id);
      if (!source) return false;
      try {
        return await realpath(source.path) === source.path && matchesFile(await lstat(source.path), source);
      } catch {
        return false;
      }
    },
    deletion,
    prepareRemoval,
    scan() {
      if (!scanPromise) scanPromise = scan().finally(() => { scanPromise = null; });
      return scanPromise;
    },
    has: id => sources.has(id),
    read(id) {
      const source = sources.get(id);
      if (!source) throw new Error('The book file is no longer in the books folder.');
      return withSource(source, file => source.member ? readZipBook(file, source.member) : readBytes(file, 0, source.size));
    },
  };
}
