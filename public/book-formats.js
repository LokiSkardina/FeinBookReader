import { addBlock, normalizeText, thumbnail } from './book-content.js';
import { parseEpub } from './epub.js';

const MAX_COVER_DATA = 12 * 1024 * 1024;

export async function parseBook(file) {
    const extensionIndex = file.name.lastIndexOf('.');
    const format = extensionIndex === -1 ? '' : file.name.slice(extensionIndex + 1).toLowerCase();
    if (!['txt', 'fb2', 'epub'].includes(format)) {
        throw new Error('Choose a TXT, FB2, or EPUB file.');
    }

    const bytes = new Uint8Array(await file.arrayBuffer());
    const fallbackTitle = file.name.slice(0, extensionIndex).trim() || 'Untitled';
    let book;
    if (format === 'epub') {
        book = await parseEpub(bytes, fallbackTitle);
    } else {
        const source = decodeBook(bytes, format);
        book = format === 'fb2' ? await parseFictionBook(source, fallbackTitle) : parsePlainText(source, fallbackTitle);
    }
    if (!book.blocks.some(block => block.kind !== 'space')) {
        throw new Error('This book contains no readable text.');
    }
    return { ...book, format };
}

export async function readBookCover(file) {
    if (/\.epub$/i.test(file.name)) return (await parseBook(file)).cover;
    const bytes = new Uint8Array(await file.arrayBuffer());
    const root = fictionBookRoot(decodeBook(bytes, 'fb2'));
    return prepareCover(root, findChild(findChild(root, 'description'), 'title-info'));
}

function decodeBook(bytes, format) {
    const [first, second] = bytes;
    if ((first === 0xff && second === 0xfe) || (first === 0x3c && second === 0x00)) {
        return decode(bytes, 'utf-16le');
    }
    if ((first === 0xfe && second === 0xff) || (first === 0x00 && second === 0x3c)) {
        return decode(bytes, 'utf-16be');
    }

    if (format === 'fb2') {
        const header = new TextDecoder().decode(bytes.subarray(0, 256));
        const declared = header.match(/^\s*<\?xml\s+[^?]*encoding\s*=\s*["']([^"']+)["']/i)?.[1];
        if (declared) {
            return decode(bytes, declared);
        }
    }

    try {
        return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
        return decode(bytes, 'windows-1251');
    }
}

function decode(bytes, encoding) {
    try {
        return new TextDecoder(encoding, { fatal: true }).decode(bytes);
    } catch {
        throw new Error(`Could not read the file using ${encoding} encoding.`);
    }
}

function parsePlainText(source, title) {
    if (source.includes('\0')) {
        throw new Error('This file does not appear to contain plain text.');
    }

    const blocks = [];
    const text = source.replace(/\r\n?/g, '\n');
    for (const paragraph of text.split(/\n(?:[\t ]*\n)+/)) {
        addBlock(blocks, 'paragraph', paragraph);
    }
    return { title, author: '', blocks };
}

function fictionBookRoot(source) {
    const document = new DOMParser().parseFromString(source, 'application/xml');
    const root = document.documentElement;
    if (root?.localName !== 'FictionBook' || root.getElementsByTagNameNS('*', 'parsererror').length) {
        throw new Error('Could not read the FB2 file. Check that the file is complete.');
    }
    return root;
}

async function prepareCover(root, titleInfo) {
    const image = findChild(findChild(titleInfo, 'coverpage'), 'image');
    const link = image && Array.from(image.attributes).find(attribute => attribute.localName === 'href')?.value.trim();
    if (!link?.startsWith('#')) return null;
    const file = findChildren(root, 'binary').find(binary => binary.getAttribute('id') === link.slice(1));
    if (!file) return null;
    const type = (file.getAttribute('content-type') || '').toLowerCase().replace(/^image\/jpg$/, 'image/jpeg');
    const content = file.textContent;
    if (!content || content.length > MAX_COVER_DATA) return null;

    try {
        const bytes = Uint8Array.from(atob(content), character => character.charCodeAt(0));
        return thumbnail(bytes, type);
    } catch {
        return null;
    }
}

async function parseFictionBook(source, fallbackTitle) {
    const root = fictionBookRoot(source);
    const description = findChild(root, 'description');
    const titleInfo = findChild(description, 'title-info');
    const title = normalizeText(findChild(titleInfo, 'book-title')?.textContent) || fallbackTitle;
    const genre = normalizeText(findChild(titleInfo, 'genre')?.textContent);
    const authors = findChildren(titleInfo, 'author').map(author => {
        const fullName = ['first-name', 'middle-name', 'last-name']
            .map(part => normalizeText(findChild(author, part)?.textContent))
            .filter(Boolean)
            .join(' ');
        return fullName || normalizeText(findChild(author, 'nickname')?.textContent);
    });
    const blocks = [];
    for (const body of findChildren(root, 'body')) {
        const name = body.getAttribute('name')?.trim().toLowerCase();
        if (name !== 'notes' && name !== 'comments' && name !== 'footnotes') {
            addFictionBookContent(body, blocks);
        }
    }
    const cover = await prepareCover(root, titleInfo);
    return { title, author: authors.filter(Boolean).join(', '), genre, blocks, cover };
}

function findChild(element, name) {
    return findChildren(element, name)[0];
}

function findChildren(element, name) {
    return element ? Array.from(element.children).filter(child => child.localName === name) : [];
}

function addFictionBookContent(element, blocks, paragraphKind = 'paragraph') {
    for (const child of element.children) {
        switch (child.localName) {
            case 'section':
            case 'poem':
            case 'stanza':
                addFictionBookContent(child, blocks, paragraphKind);
                break;
            case 'cite':
            case 'epigraph':
                addFictionBookContent(child, blocks, 'quote');
                break;
            case 'title': {
                const title = findChildren(child, 'p').map(paragraph => paragraph.textContent).join(' ');
                addBlock(blocks, 'title', normalizeText(title || child.textContent));
                break;
            }
            case 'subtitle':
                addBlock(blocks, 'subtitle', normalizeText(child.textContent));
                break;
            case 'text-author':
            case 'p':
                addBlock(blocks, paragraphKind, normalizeText(child.textContent));
                break;
            case 'v':
                addBlock(blocks, 'verse', normalizeText(child.textContent));
                break;
            case 'empty-line':
                if (blocks.length && blocks.at(-1).kind !== 'space') {
                    blocks.push({ kind: 'space', text: '' });
                }
                break;
        }
    }
}
