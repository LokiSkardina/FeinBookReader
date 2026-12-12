import { dataOffset, directoryInfo, maxBookSize, maxEpubBlocks, zipEntries, zipTailSize } from './zip.mjs';
import { addBlock, normalizeText, thumbnail } from './book-content.js';

const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
    for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
    return value;
});

function archive(bytes) {
    const start = Math.max(0, bytes.length - zipTailSize);
    const info = directoryInfo(bytes.subarray(start), start);
    const entries = new Map();
    for (const entry of zipEntries(bytes.subarray(info.offset, info.offset + info.length), info)) {
        entries.set(entry.path.replace(/^\.\/+/, ''), entry);
    }
    // Read only the package, navigation, spine documents and selected cover.
    // Bound the *actual* decompressed bytes, even if a ZIP size is incorrect.
    let remaining = maxBookSize;
    async function read(path) {
        const entry = entries.get(path);
        if (!entry) throw new Error('A required file is missing from this EPUB.');
        if (entry.reason) throw new Error(entry.reason);
        if (entry.size > remaining) throw new Error('The unpacked EPUB exceeds the 64 MiB import limit.');
        remaining -= entry.size;
        const offset = dataOffset(bytes.subarray(entry.offset, entry.offset + 30), entry);
        let data = bytes.subarray(offset, offset + entry.compressedSize);
        if (entry.method === 8) {
            const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
            const output = new Uint8Array(entry.size);
            let written = 0;
            for await (const chunk of stream) {
                if (written + chunk.length > output.length) throw new Error('Invalid EPUB entry size.');
                output.set(chunk, written);
                written += chunk.length;
            }
            data = output.subarray(0, written);
        }
        let crc = -1;
        for (const byte of data) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255];
        if (data.length !== entry.size || (~crc >>> 0) !== entry.checksum) throw new Error('Damaged EPUB entry.');
        return data;
    }

    async function documentAt(path, html = false) {
        const data = await read(path);
        const encoding = data[0] === 255 ? 'utf-16le' : data[0] === 254 ? 'utf-16be' : 'utf-8';
        const source = new TextDecoder(encoding).decode(data);
        const doc = new DOMParser().parseFromString(source, html ? 'application/xhtml+xml' : 'application/xml');
        if (!first(doc, 'parsererror')) return doc;
        if (!html) throw new Error('Invalid EPUB metadata.');
        // Older EPUBs can contain HTML entities or unclosed tags. Keep their
        // markup in an inert template. Only plain text reaches the reader.
        const template = document.createElement('template');
        template.innerHTML = source;
        return template.content;
    }
    return { entries, read, documentAt };
}

function elements(root, name) {
    return root ? Array.from(root.querySelectorAll(name)) : [];
}

function first(root, name) {
    return root?.querySelector(name);
}

function text(root) {
    return normalizeText(root?.textContent);
}

// EPUB references are relative to the document containing the link. They
// resolve exclusively to keys in the in-memory archive, never network URLs.
function reference(base, href) {
    if (!href || /^(?:[a-z][\w+.-]*:|\/\/)/i.test(href)) return null;
    const [file, fragment = ''] = href.split('#');
    const parts = file.startsWith('/') ? [] : base.split('/').slice(0, -1);
    try {
        for (const part of decodeURIComponent(file.split('?')[0]).split('/')) {
            if (part === '..') {
                if (!parts.length) return null;
                parts.pop();
            } else if (part && part !== '.') parts.push(part);
        }
        return { path: file ? parts.join('/') : base, id: decodeURIComponent(fragment) };
    } catch {
        return null;
    }
}

function attribute(element, name) {
    return Array.from(element.attributes).find(item => item.localName === name)?.value;
}

async function navigation(zip, manifest, spine) {
    const items = [...manifest.values()];
    const nav = items.find(item => item.properties.includes('nav'));
    const ncx = manifest.get(spine.getAttribute('toc')) || items.find(item => item.type === 'application/x-dtbncx+xml');
    const targets = new Map();
    function record(item, node, href, label, parentTag) {
        const link = reference(item.path, href);
        if (!link || !label) return;
        let level = parentTag === 'li' ? -1 : 0;
        for (let parent = node.parentElement; parent; parent = parent.parentElement) {
            if (parent.localName === parentTag) level++;
        }
        if (!targets.has(link.path)) targets.set(link.path, new Map());
        targets.get(link.path).set(link.id, { chapter: label.slice(0, 500), level: Math.max(0, Math.min(3, level)) });
    }
    // Broken optional navigation should not make otherwise readable books fail.
    if (nav) {
        try {
            const doc = await zip.documentAt(nav.path, true);
            const lists = elements(doc, 'nav');
            const toc = lists.find(node => attribute(node, 'type')?.split(/\s+/).includes('toc') ||
                node.getAttribute('role') === 'doc-toc') || lists[0];
            for (const a of elements(toc, 'a[href]')) record(nav, a, a.getAttribute('href'), text(a), 'li');
        } catch { /* Try the EPUB 2 contents below. */ }
    }
    if (!targets.size && ncx) {
        try {
            const doc = await zip.documentAt(ncx.path);
            for (const point of elements(doc, 'navPoint')) {
                record(ncx, point, first(point, 'content')?.getAttribute('src'), text(first(point, 'navLabel')), 'navPoint');
            }
        } catch { /* Use headings in the reading order. */ }
    }
    return targets;
}

const skipTags = new Set(['head', 'title', 'script', 'style', 'noscript', 'template', 'svg', 'iframe', 'object', 'nav', 'audio', 'video']);
const blockTags = new Set(['p', 'div', 'section', 'article', 'header', 'footer', 'aside', 'li', 'blockquote', 'pre', 'tr', 'dt', 'dd', 'figure', 'figcaption']);

function appendDocument(blocks, root, targets) {
    const start = blocks.length;
    const anchors = new Map([['', start]]);
    let buffer = '';
    let kind = 'paragraph';
    function flush() {
        addBlock(blocks, kind, normalizeText(buffer));
        buffer = '';
    }
    function visit(node, inherited) {
        if (node.nodeType === Node.TEXT_NODE || node.nodeType === Node.CDATA_SECTION_NODE) {
            buffer += node.data;
            kind = inherited;
            return;
        }
        const tag = node.localName;
        if (skipTags.has(tag) || node.hasAttribute?.('hidden')) return;
        const heading = /^h[1-6]$/.test(tag) || /^(?:title|chapter-title)\d*$/i.test(node.getAttribute?.('class'));
        const block = heading || blockTags.has(tag) || tag === 'br';
        if (block && inherited !== 'title') flush();
        const id = node.id || node.getAttribute?.('name');
        if (id && targets?.has(id)) anchors.set(id, blocks.length);
        const next = heading ? 'title' : tag === 'blockquote' ? 'quote' : inherited;
        if (tag === 'td' || tag === 'th' || (block && inherited === 'title')) buffer += ' ';
        for (const child of node.childNodes) visit(child, next);
        if (block && inherited !== 'title') flush();
    }
    visit(root, 'paragraph');
    flush();
    for (const [id, chapter] of targets || []) {
        const position = anchors.get(id);
        if (position === undefined || position >= blocks.length) continue;
        const block = blocks[position];
        Object.assign(block, chapter);
        if (block.text === chapter.chapter) block.kind = 'title';
    }
}

async function readCover(zip, manifest, metadata, guide, packagePath, firstPage) {
    const items = [...manifest.values()];
    const coverId = elements(metadata, 'meta').find(node => node.getAttribute('name') === 'cover')?.getAttribute('content');
    const guideHref = elements(guide, 'reference').find(node => node.getAttribute('type') === 'cover')?.getAttribute('href');
    const candidates = [
        items.find(item => item.properties.includes('cover-image'))?.path,
        manifest.get(coverId)?.path, reference(packagePath, guideHref)?.path,
        items.find(item => /(^|\/)cover\.(jpe?g|png|webp|gif)$/i.test(item.path))?.path,
        firstPage,
    ];
    for (let path of new Set(candidates.filter(Boolean))) {
        try {
            if (/\.x?html?$/i.test(path)) {
                const doc = await zip.documentAt(path, true);
                const image = first(doc, 'img, image');
                if (!image) continue;
                path = reference(path, image.getAttribute('src') || attribute(image, 'href'))?.path;
            }
            const entry = zip.entries.get(path);
            if (!entry || entry.size > 12 * 1024 * 1024) continue;
            const type = items.find(item => item.path === path)?.type || 'image/' + path.split('.').pop().toLowerCase();
            const cover = await thumbnail(await zip.read(path), type.replace(/^image\/jpg$/, 'image/jpeg'));
            if (cover) return cover;
        } catch { /* Keep the fallback cover if a thumbnail cannot be made. */ }
    }
    return null;
}

export async function parseEpub(bytes, fallbackTitle) {
    let zip;
    try {
        zip = archive(bytes);
    } catch {
        throw new Error('Could not open this EPUB. Check that the file is complete.');
    }
    const container = await zip.documentAt('META-INF/container.xml');
    const packagePath = reference('', first(container, 'rootfile')?.getAttribute('full-path'))?.path;
    const doc = await zip.documentAt(packagePath);
    const metadata = first(doc, 'metadata');
    const spine = first(doc, 'spine');
    if (!spine) throw new Error('Missing EPUB reading order.');
    const title = text(first(metadata, 'title')) || fallbackTitle;
    const author = elements(metadata, 'creator').map(text).filter(Boolean).join(', ');
    const genre = text(first(metadata, 'subject'));
    const manifest = new Map();
    for (const item of elements(first(doc, 'manifest'), 'item')) {
        const path = reference(packagePath, item.getAttribute('href'))?.path;
        if (path) manifest.set(item.getAttribute('id'), {
            path, type: item.getAttribute('media-type'), properties: (item.getAttribute('properties') || '').split(/\s+/),
        });
    }
    const encrypted = new Set();
    if (zip.entries.has('META-INF/encryption.xml')) {
        const encryption = await zip.documentAt('META-INF/encryption.xml');
        for (const node of elements(encryption, 'CipherReference')) {
            encrypted.add(reference('', node.getAttribute('URI'))?.path);
        }
    }
    const targets = await navigation(zip, manifest, spine);
    const blocks = [];
    let coverPage;
    for (const ref of elements(spine, 'itemref')) {
        if (ref.getAttribute('linear') === 'no') continue;
        const item = manifest.get(ref.getAttribute('idref'));
        if (!item) throw new Error('The EPUB reading order refers to a missing chapter.');
        if (encrypted.has(item.path)) throw new Error('This EPUB has encrypted text. Choose a DRM-free copy.');
        if (item.type?.startsWith('image/')) {
            if (!blocks.length) coverPage ||= item.path;
            continue;
        }
        const chapter = await zip.documentAt(item.path, true);
        const root = first(chapter, 'body') || chapter;
        appendDocument(blocks, root, targets.get(item.path));
        if (!blocks.length && first(root, 'img, image')) coverPage ||= item.path;
        if (blocks.length > maxEpubBlocks) throw new Error('This EPUB contains too many text blocks.');
    }
    if (!blocks.length) throw new Error('This EPUB has no readable text. Image-only books are not supported.');
    const cover = await readCover(zip, manifest, metadata, first(doc, 'guide'), packagePath, coverPage);
    return { title, author, genre, blocks, cover };
}
