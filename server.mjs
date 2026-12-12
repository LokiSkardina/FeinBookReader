import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createBookFolder, maxBookSize, validBookName } from './book-folder.mjs';
import { maxEpubBlocks } from './public/zip.mjs';

const appDir = fileURLToPath(new URL('.', import.meta.url));
const portable = process.argv.includes('--portable');
const root = portable ? resolve(appDir, '..') : appDir;
const publicDir = join(appDir, 'public');
const host = '127.0.0.1';
const maxJsonBytes = 64 * 1024 * 1024;
const maxCoverBytes = 512 * 1024;
const formats = new Set(['txt', 'fb2', 'epub']);
const blockKinds = new Set(['title', 'subtitle', 'paragraph', 'quote', 'verse', 'space']);
const readingStatuses = new Set(['later', 'reading', 'finished']);
const fontNames = new Set(['Segoe UI', 'Calibri', 'Verdana', 'Arial', 'Georgia', 'Cambria', 'Times New Roman']);
const defaults = { theme: 'day', fontFamily: 'serif', fontSize: 18, orientation: 'portrait' };
const types = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function isInside(directory, path) {
  const child = relative(directory, path);
  return child !== '' && child !== '..' && !child.startsWith('..' + sep) && !isAbsolute(child);
}

async function checkWorkspacePath(path) {
  if (!isInside(root, path)) throw new Error('The path must be inside the project folder.');
  const physicalRoot = await realpath(root);
  for (let part = path; isInside(root, part); part = dirname(part)) {
    try {
      if (!isInside(physicalRoot, await realpath(part))) {
        throw new Error('The path must be inside the project folder.');
      }
      return;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}

async function readJson(path, fallback) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
}

async function retrySharingLock(action) {
  for (let retry = 0; ; retry++) {
    try {
      return await action();
    } catch (error) {
      // A Windows sharing lock can briefly prevent an atomic replacement or removal.
      if (process.platform !== 'win32' || retry === 3 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
      await delay(25 * 2 ** retry);
    }
  }
}

async function replaceFile(directory, name, contents) {
  await mkdir(directory, { recursive: true });
  const destination = join(directory, name);
  const temporary = join(directory, `.${name}.${randomUUID()}.tmp`);

  try {
    await writeFile(temporary, contents, { flag: 'wx' });
    await retrySharingLock(() => rename(temporary, destination));
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

function replaceJson(directory, name, value) {
  return replaceFile(directory, name, JSON.stringify(value));
}

function decodeCover(cover) {
  if (cover == null) return null;
  if (typeof cover !== 'string' || cover.length > Math.ceil(maxCoverBytes / 3) * 4 ||
      !/^[a-z0-9+/]+={0,2}$/i.test(cover)) {
    throw new RequestError(400, 'Invalid cover image.');
  }
  const contents = Buffer.from(cover, 'base64');
  if (contents.length > maxCoverBytes || contents.length < 16 || contents.toString('ascii', 0, 4) !== 'RIFF' ||
      contents.toString('ascii', 8, 12) !== 'WEBP') {
    throw new RequestError(400, 'Invalid cover image.');
  }
  return contents;
}

function sendJson(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

async function readBytes(request, limit) {
  if (Number(request.headers['content-length']) > limit) {
    throw new RequestError(413, 'This book is too large to import.');
  }

  let length = 0;
  const chunks = [];
  for await (const chunk of request) {
    length += chunk.length;
    if (length > limit) throw new RequestError(413, 'This book is too large to import.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readBody(request) {
  if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new RequestError(415, 'Expected JSON data.');
  }
  const bytes = await readBytes(request, maxJsonBytes);
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new RequestError(400, 'Could not read the request data.');
  }
}

async function readImport(request) {
  const type = request.headers['content-type'] || '';
  if (!/^multipart\/form-data;/i.test(type)) return { body: await readBody(request) };

  // Keep the original encoding and embedded images intact alongside the parsed book.
  const bytes = await readBytes(request, maxBookSize + maxJsonBytes + 8192);
  let form;
  try {
    form = await new Response(bytes, { headers: { 'Content-Type': type } }).formData();
  } catch {
    throw new RequestError(400, 'Could not read the selected file.');
  }
  const original = form.get('file');
  const parsed = form.get('book');
  if (!(original instanceof File) || !original.size || !(parsed instanceof File)) {
    throw new RequestError(400, 'Missing book data.');
  }
  if (original.size > maxBookSize || parsed.size > maxJsonBytes) {
    throw new RequestError(413, 'This book is too large to import.');
  }
  let body;
  try {
    body = JSON.parse(await parsed.text());
  } catch {
    throw new RequestError(400, 'Could not read the book data.');
  }
  if (body?.sourceId !== undefined || !validBookName(original.name, body?.format)) {
    throw new RequestError(400, 'Choose a TXT, FB2, or EPUB file with a valid file name.');
  }
  return { body, original };
}

function createBook(body, id = randomUUID()) {
  const { title, author, format, blocks, genre } = body ?? {};
  if (typeof title !== 'string' || !title.trim() || typeof author !== 'string' || !formats.has(format)) {
    throw new RequestError(400, 'Invalid book title, author or format.');
  }
  if (!Array.isArray(blocks) || !blocks.length || blocks.length > (format === 'epub' ? maxEpubBlocks : 100_000) ||
      !blocks.every(block => blockKinds.has(block?.kind) && typeof block.text === 'string') ||
      !blocks.some(block => block.text.trim())) {
    throw new RequestError(400, 'This book contains no readable text.');
  }
  return {
    id,
    title: title.trim().slice(0, 500),
    author: author.trim().slice(0, 300),
    ...(typeof genre === 'string' && genre.trim() ? { genre: genre.trim().slice(0, 100) } : {}),
    format,
    addedAt: new Date().toISOString(),
    blockCount: blocks.length,
    lastReadAt: null,
    position: null,
    finished: false,
  };
}

function contentDigest(book, blocks) {
  const content = JSON.stringify([book.title, book.author, book.format, blocks]);
  return createHash('sha256').update(content).digest('hex');
}

function validateSettings(value) {
  const { theme, fontFamily, fontName, fontSize, orientation, dismissedImports } = value ?? {};
  if (!['day', 'night'].includes(theme) || !['serif', 'sans'].includes(fontFamily) ||
      (fontName !== undefined && !fontNames.has(fontName)) ||
      !Number.isInteger(fontSize) || fontSize < 14 || fontSize > 40 ||
      !['portrait', 'landscape'].includes(orientation)) {
    throw new RequestError(400, 'Could not save these reading settings.');
  }
  if (dismissedImports !== undefined && (!Array.isArray(dismissedImports) ||
      !dismissedImports.every(item => Array.isArray(item) && item.length === 2 &&
        typeof item[0] === 'string' && /^[a-f0-9]{64}$/.test(item[0]) && typeof item[1] === 'string'))) {
    throw new RequestError(400, 'Could not save import details.');
  }
  return { theme, fontFamily, fontName, fontSize, orientation, dismissedImports };
}

async function sendStatic(request, response, pathname) {
  const path = resolve(publicDir, '.' + (pathname === '/' ? '/index.html' : pathname));
  const type = types[extname(path)];
  if (!type || !isInside(publicDir, path)) throw new RequestError(404, 'Page not found.');

  try {
    const [realPublic, realFile] = await Promise.all([realpath(publicDir), realpath(path)]);
    if (!isInside(realPublic, realFile)) throw new RequestError(404, 'Page not found.');
    const contents = await readFile(realFile);
    response.writeHead(200, { 'Content-Type': type, 'Content-Length': contents.length });
    response.end(request.method === 'HEAD' ? undefined : contents);
  } catch (error) {
    if (['ENOENT', 'EISDIR', 'ENOTDIR'].includes(error.code)) {
      throw new RequestError(404, 'Page not found.');
    }
    throw error;
  }
}

export async function createFeinServer({ dataDir = 'data', booksDir = 'books' } = {}) {
  const data = resolve(root, dataDir);
  const bookDir = join(data, 'books');
  const coverDir = join(data, 'covers');
  const sourceDir = resolve(root, booksDir);
  await Promise.all([data, bookDir, coverDir, publicDir, sourceDir].map(checkWorkspacePath));
  await mkdir(sourceDir, { recursive: true });
  const physicalSource = await realpath(sourceDir);
  if (physicalSource !== join(await realpath(root), relative(root, sourceDir))) {
    throw new Error('The books folder cannot be a link to another directory.');
  }
  const bookFolder = createBookFolder(physicalSource);
  let catalog = await readJson(join(data, 'library.json'), { books: [], settings: defaults });
  const legacyDigests = new Map();
  let pending = Promise.resolve();

  async function removeBookFiles(id) {
    if (!/^[a-f0-9-]{36}$/.test(id)) return false;
    const files = [join(bookDir, `${id}.json`), join(coverDir, `${id}.webp`)];
    const results = await Promise.allSettled(files.map(async path => {
      await checkWorkspacePath(path);
      await retrySharingLock(() => rm(path, { force: true }));
    }));
    return results.every(result => result.status === 'fulfilled');
  }

  // Persist the catalog change before removing its managed files. Retry leftovers on startup.
  for (const id of Object.keys(catalog.deletedBooks ?? {})) {
    await removeBookFiles(id);
  }

  function mutate(action) {
    const result = pending.then(action);
    pending = result.catch(() => {});
    return result;
  }

  async function save(next) {
    await replaceJson(data, 'library.json', next);
    catalog = next;
  }

  function getBook(id) {
    const book = catalog.books.find(entry => entry.id === id);
    if (!book) throw new RequestError(404, 'Book not found.');
    return book;
  }

  async function storedDigest(book) {
    let digest = book.digest ?? legacyDigests.get(book.id);
    if (!digest) {
      const content = await readJson(join(bookDir, `${book.id}.json`), null).catch(() => null);
      if (!content) return null;
      digest = contentDigest(book, content);
      legacyDigests.set(book.id, digest);
    }
    return digest;
  }

  async function findDuplicate(book) {
    for (const entry of catalog.books) {
      if (entry.title !== book.title || entry.author !== book.author || entry.format !== book.format ||
          entry.blockCount !== book.blockCount) continue;

      if (await storedDigest(entry) === book.digest) return entry;
    }
    return null;
  }

  async function saveCover(id, contents) {
    if (contents) await replaceFile(coverDir, `${id}.webp`, contents);
    return Boolean(contents);
  }

  function sourcesOf(book) {
    const ids = [];
    for (const [source, id] of Object.entries(catalog.folderImports ?? {})) {
      if (id !== book.id || !bookFolder.has(source)) continue;
      if (book.sourceId === source) ids.unshift(source);
      else ids.push(source);
    }
    return ids;
  }

  async function importBook(body, original) {
    const book = createBook(body);
    const source = body.sourceId;
    if (!original && typeof source !== 'string') throw new RequestError(400, 'A book file is required.');
    const blocks = body.blocks.map(({ kind, text, chapter, level }) => {
      if (book.format === 'epub' && typeof chapter === 'string' && chapter.trim()) {
        return { kind, text, chapter: chapter.trim().slice(0, 500), level: Number.isInteger(level) ? Math.min(3, Math.max(0, level)) : 0 };
      }
      return { kind, text };
    });
    const cover = decodeCover(body.cover);

    return mutate(async () => {
      const imported = catalog.folderImports ?? {};
      if (!original && !await bookFolder.available(source)) {
        throw new RequestError(409, 'The file is no longer in the books folder.');
      }
      const linked = source && catalog.books.find(entry => entry.id === imported[source]);
      if (body.cacheFor !== undefined) {
        if (!linked || linked.id !== body.cacheFor || linked.trashed || linked.format !== book.format ||
            linked.blockCount !== blocks.length || (linked.digest && contentDigest(linked, blocks) !== linked.digest)) {
          throw new RequestError(409, 'The original book changed. Refresh the library and try again.');
        }
        // The text cache is optional. Reading must also work if it cannot be saved.
        await replaceJson(bookDir, linked.id + '.json', blocks).catch(() => {});
        return { book: linked, added: false };
      }
      if (linked) return { book: linked, added: false };

      book.digest = contentDigest(book, blocks);
      const duplicate = await findDuplicate(book);
      if (original && duplicate) await bookFolder.scan();
      const present = duplicate && sourcesOf(duplicate).length > 0;
      if (original && present) return { book: duplicate, added: false };
      if (original) {
        try {
          book.sourceId = await bookFolder.store(original, book.format);
          await bookFolder.scan();
          if (!bookFolder.has(book.sourceId)) throw new Error('The saved file changed.');
        } catch {
          throw new RequestError(500, 'Could not save the original file in the books folder.');
        }
      } else {
        book.sourceId = source;
      }

      // A file can return under a new path or timestamp. Reuse its ID, progress
      // and Trash status, even if the cached text has been cleared.
      const entry = duplicate ? { ...duplicate, digest: book.digest } : book;
      if (!present) entry.sourceId = book.sourceId;
      try {
        if (!entry.hasCover) entry.hasCover = await saveCover(entry.id, cover);
        const books = duplicate
          ? catalog.books.map(item => item.id === entry.id ? entry : item)
          : [...catalog.books, entry];
        await save({ ...catalog, books, folderImports: { ...imported, [book.sourceId]: entry.id } });
      } catch (error) {
        if (!duplicate) await removeBookFiles(entry.id);
        throw error;
      }
      return { book: entry, added: !present };
    });
  }

  async function readBook(id) {
    const book = getBook(id);
    if (book.trashed) throw new RequestError(409, 'Restore this book from Trash before opening it.');
    if (!sourcesOf(book).length) await bookFolder.scan();
    let source;
    for (const key of sourcesOf(book)) {
      if (await bookFolder.available(key)) {
        source = bookFolder.describe(key);
        break;
      }
    }
    if (!source) throw new RequestError(404, 'The original file is no longer in the books folder.');
    const blocks = await readJson(join(bookDir, id + '.json'), null).catch(() => null);
    if (Array.isArray(blocks) && blocks.length === book.blockCount &&
        (!book.digest || contentDigest(book, blocks) === book.digest)) {
      return { book, blocks };
    }
    return { book, source };
  }

  async function updateBook(id, changes) {
    return mutate(async () => {
      const current = getBook(id);
      const fields = await changes(current);
      const updated = { ...current, ...fields };
      await save({ ...catalog, books: catalog.books.map(entry => entry.id === id ? updated : entry) });
      return updated;
    });
  }

  // Keep history in library.json, but only files that are actually present
  // contribute cards and counts to the library (including Trash).
  async function folderListing() {
    const { files, skipped } = await bookFolder.scan();
    const imported = catalog.folderImports ?? {};
    const booksById = new Map(catalog.books.map(book => [book.id, book]));
    const images = new Set(await readdir(coverDir).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    }));
    const present = new Set();
    const pending = [];
    const covers = [];
    for (const file of files) {
      const book = booksById.get(imported[file.id]);
      if (!book) {
        pending.push(file);
        continue;
      }
      if (book.format !== 'txt' && book.hasCover !== false && !images.has(book.id + '.webp')) {
        covers.push({ ...file, bookId: book.id });
      }
      const primary = book.sourceId && bookFolder.has(book.sourceId) && imported[book.sourceId] === book.id;
      if (primary ? file.id !== book.sourceId : present.has(book.id)) {
        skipped.push({ id: file.id, name: file.source, reason: 'Already imported.' });
      }
      present.add(book.id);
    }
    const books = catalog.books.filter(book => present.has(book.id)).map(book =>
      book.hasCover && !images.has(book.id + '.webp') ? { ...book, hasCover: false } : book);
    return { books, files: pending, covers, skipped };
  }

  async function deletionFor(id) {
    const current = getBook(id);
    if (!current.trashed) throw new RequestError(409, 'Move the book to Trash first.');
    await bookFolder.scan();
    const [source, ...others] = sourcesOf(current);
    if (!source) throw new RequestError(409, 'The original file moved or changed. Check the books folder.');
    const details = await bookFolder.deletion(source);
    return { ...details, source, remaining: others.length };
  }

  async function deleteBook(id, token) {
    return mutate(async () => {
      const target = await deletionFor(id);
      if (target.token !== token) throw new RequestError(409, 'The file changed. Close this dialog and try again.');
      let removal;
      try {
        removal = await bookFolder.prepareRemoval(target.source, token);
      } catch {
        throw new RequestError(409, 'Could not safely remove this file. Check the books folder and try again.');
      }
      const previous = catalog;
      try {
        // Rewriting a shared ZIP changes the IDs of all its remaining entries.
        const links = {};
        for (const [source, bookId] of Object.entries(catalog.folderImports)) {
          if (source === target.source || (bookId === id && !target.remaining)) continue;
          links[removal.replacements.get(source) ?? source] = bookId;
        }
        const books = catalog.books.filter(book => book.id !== id || target.remaining).map(book => {
          if (book.id === id) {
            const next = sourcesOf(book).find(source => source !== target.source);
            return { ...book, sourceId: removal.replacements.get(next) ?? next };
          }
          if (!removal.replacements.has(book.sourceId)) return book;
          return { ...book, sourceId: removal.replacements.get(book.sourceId) };
        });
        const next = { ...catalog, books, folderImports: links };
        if (!target.remaining) next.deletedBooks = { ...catalog.deletedBooks, [id]: true };
        await save(next);
        try {
          await retrySharingLock(() => removal.commit());
        } catch {
          await save(previous);
          throw new RequestError(409, 'Could not delete the file. Check that it is unchanged and writable.');
        }
      } finally {
        await removal.discard().catch(() => {});
      }
      if (!target.remaining) legacyDigests.delete(id);
      const cleaned = target.remaining ? true : await removeBookFiles(id);
      // The removal has succeeded. A later scan can refresh the remaining ZIP
      // entries even if another directory is temporarily unreadable.
      if (removal.replacements.size) await bookFolder.scan().catch(() => {});
      return { cleaned, remaining: target.remaining };
    });
  }

  async function api(request, response, pathname) {
    if (request.method === 'GET' && pathname === '/api/library') {
      const listing = await mutate(folderListing);
      sendJson(response, 200, { ...listing, settings: catalog.settings });
      return;
    }

    if (request.method === 'GET' && pathname === '/api/book-folder') {
      // Do not scan a partially copied file or re-import it before its ID is saved.
      const listing = await mutate(folderListing);
      sendJson(response, 200, listing);
      return;
    }

    const source = /^\/api\/book-folder\/([a-f0-9]{64})$/.exec(pathname);
    if (request.method === 'GET' && source) {
      let bytes;
      try {
        bytes = await bookFolder.read(source[1]);
      } catch {
        throw new RequestError(422, 'Could not read the file from the books folder.');
      }
      response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': bytes.length });
      response.end(bytes);
      return;
    }

    if (request.method === 'POST' && pathname === '/api/books') {
      const { body, original } = await readImport(request);
      const result = await importBook(body, original);
      sendJson(response, result.added ? 201 : 200, result);
      return;
    }

    if (request.method === 'PUT' && pathname === '/api/settings') {
      const settings = validateSettings(await readBody(request));
      await mutate(() => save({ ...catalog, settings }));
      sendJson(response, 200, { settings });
      return;
    }

    const detail = /^\/api\/books\/([a-f0-9-]{36})(?:\/(progress|trash|status|cover|deletion|favorite))?$/.exec(pathname);
    if (detail && request.method === 'GET' && !detail[2]) {
      sendJson(response, 200, await mutate(() => readBook(detail[1])));
      return;
    }

    if (detail?.[2] === 'deletion' && request.method === 'GET') {
      sendJson(response, 200, await mutate(() => deletionFor(detail[1])));
      return;
    }

    if (detail && !detail[2] && request.method === 'DELETE') {
      const { token } = await readBody(request) ?? {};
      sendJson(response, 200, await deleteBook(detail[1], token));
      return;
    }

    if (detail?.[2] === 'cover' && request.method === 'GET') {
      const book = getBook(detail[1]);
      if (!book.hasCover) throw new RequestError(404, 'No cover for this book.');
      const contents = await readFile(join(coverDir, `${book.id}.webp`)).catch(error => {
        if (error.code === 'ENOENT') throw new RequestError(404, 'Cover file not found.');
        throw error;
      });
      response.writeHead(200, {
        'Content-Type': 'image/webp',
        'Content-Length': contents.length,
        'Cache-Control': 'private, max-age=86400',
      });
      response.end(contents);
      return;
    }

    if (detail?.[2] === 'cover' && request.method === 'PATCH') {
      const { sourceId, cover } = await readBody(request) ?? {};
      if (typeof sourceId !== 'string' || catalog.folderImports?.[sourceId] !== detail[1] || !bookFolder.has(sourceId)) {
        throw new RequestError(409, 'The cover source is no longer available.');
      }
      const contents = decodeCover(cover);
      const book = await updateBook(detail[1], async current => ({
        hasCover: await saveCover(current.id, contents),
      }));
      sendJson(response, 200, { book });
      return;
    }

    if (detail?.[2] === 'progress' && request.method === 'PATCH') {
      const { position, finished, location } = await readBody(request) ?? {};
      const book = await updateBook(detail[1], current => {
        if (!Number.isInteger(position) || position < 0 || position >= current.blockCount ||
            (location !== undefined && location !== 'title' && (typeof location !== 'string' ||
              !/^\d{1,6}:\d{1,7}$/.test(location) || !location.startsWith(position + ':'))) ||
            typeof finished !== 'boolean') {
          throw new RequestError(400, 'Invalid reading position.');
        }
        return { position, location, finished, readingStatus: finished ? 'finished' : 'reading', lastReadAt: new Date().toISOString() };
      });
      sendJson(response, 200, { book });
      return;
    }

    if (detail?.[2] === 'favorite' && request.method === 'PATCH') {
      const { favorite } = await readBody(request) ?? {};
      if (typeof favorite !== 'boolean') throw new RequestError(400, 'Invalid favorite status.');
      const book = await updateBook(detail[1], () => ({ favorite }));
      sendJson(response, 200, { book });
      return;
    }

    if (detail?.[2] === 'status' && request.method === 'PATCH') {
      const { status } = await readBody(request) ?? {};
      if (!readingStatuses.has(status)) throw new RequestError(400, 'Invalid reading status.');
      const book = await updateBook(detail[1], () => ({
        readingStatus: status, finished: status === 'finished', trashed: false,
      }));
      sendJson(response, 200, { book });
      return;
    }

    if (detail?.[2] === 'trash' && request.method === 'PATCH') {
      const { trashed } = await readBody(request) ?? {};
      if (typeof trashed !== 'boolean') throw new RequestError(400, 'Invalid Trash status.');
      const book = await updateBook(detail[1], () => ({ trashed }));
      sendJson(response, 200, { book });
      return;
    }

    throw new RequestError(404, 'Unknown action.');
  }

  const server = createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Content-Security-Policy', "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'");
    response.setHeader('X-Content-Type-Options', 'nosniff');
    try {
      const localHost = `${host}:${server.address().port}`;
      if (request.headers.host !== localHost ||
          (request.headers.origin && request.headers.origin !== `http://${localHost}`) ||
          request.headers['sec-fetch-site'] === 'cross-site') {
        throw new RequestError(403, 'Access is restricted to the local reader.');
      }

      let pathname;
      try {
        pathname = decodeURIComponent(new URL(request.url, `http://${localHost}`).pathname);
      } catch {
        throw new RequestError(400, 'Invalid address.');
      }

      if (pathname.startsWith('/api/')) {
        await api(request, response, pathname);
      } else if (['GET', 'HEAD'].includes(request.method)) {
        await sendStatic(request, response, pathname);
      } else {
        throw new RequestError(405, 'Method not allowed.');
      }
    } catch (error) {
      if (response.destroyed) return;
      if (error instanceof RequestError) {
        sendJson(response, error.status, { error: error.message });
      } else {
        sendJson(response, 500, { error: 'Could not read or save the reader data.' });
      }
    }
  });

  return server;
}

async function openBrowser(address, data) {
  const searchRoots = [process.env.ProgramW6432, process.env.ProgramFiles,
    process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean);
  const browsers = [
    { name: 'edge', parts: ['Microsoft', 'Edge', 'Application', 'msedge.exe'] },
    { name: 'chrome', parts: ['Google', 'Chrome', 'Application', 'chrome.exe'] },
  ];
  let browserFound = false;

  for (const browser of browsers) {
    for (const directory of new Set(searchRoots)) {
      const executable = join(directory, ...browser.parts);
      const installed = await stat(executable).catch(() => null);
      if (!installed?.isFile()) continue;
      browserFound = true;

      const browserDir = join(data, 'browser', browser.name);
      const profile = join(browserDir, 'profile');
      const cache = join(browserDir, 'cache');
      const temporary = join(browserDir, 'temp');
      try {
        for (const path of [profile, cache, temporary]) {
          await checkWorkspacePath(path);
          await mkdir(path, { recursive: true });
        }

        const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
          !['TEMP', 'TMP', 'TMPDIR'].includes(name.toUpperCase())));
        await launchBrowser(executable, [
          `--app=${address}`, `--user-data-dir=${profile}`, `--disk-cache-dir=${cache}`,
          '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
          '--disable-component-update', '--disable-default-apps', '--disable-sync',
        ], { cwd: browserDir, env: { ...env, TEMP: temporary, TMP: temporary, TMPDIR: temporary } });
        return;
      } catch {
        // Try the next installed browser while keeping the local server running.
      }
    }
  }

  console.log(browserFound ? 'Could not open Edge or Chrome with a project-local profile.' : 'Edge and Chrome were not found.');
  console.log(`Open this address in your browser: ${address}`);
}

function launchBrowser(executable, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { ...options, detached: true, stdio: 'ignore' });
    const ready = setTimeout(() => {
      child.unref();
      resolve();
    }, 350);
    child.once('error', error => {
      clearTimeout(ready);
      reject(error);
    });
    child.once('exit', code => {
      clearTimeout(ready);
      if (code === 0) resolve();
      else reject(new Error('Browser exited before opening.'));
    });
  });
}

async function start() {
  const port = portable ? 0 : Number(process.env.FEIN_PORT ?? 4173);
  if (!portable && (!Number.isInteger(port) || port < 1 || port > 65_535)) {
    throw new Error('Invalid reader port.');
  }

  const server = await createFeinServer({ dataDir: portable ? 'data' : process.env.FEIN_DATA_DIR });
  server.listen(port, host);
  await once(server, 'listening');
  const address = `http://${host}:${server.address().port}/`;
  if (portable) {
    // The Windows host owns the input pipe. EOF also stops us if it crashes.
    process.stdin.once('end', () => server.close());
    process.stdin.resume();
    console.log(address);
    return;
  }
  console.log(`Fein Book Reader: ${address}`);

  if (process.platform === 'win32' && process.argv.includes('--open')) {
    await openBrowser(address, resolve(root, process.env.FEIN_DATA_DIR ?? 'data'));
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  start().catch(error => {
    console.error(error.code === 'EADDRINUSE'
      ? 'This port is in use. Check if the reader is already open.'
      : 'Could not start the reader. Check the data folder and port.');
    process.exitCode = 1;
  });
}
