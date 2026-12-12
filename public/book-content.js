const MAX_PROSE_LENGTH = 1800;
const coverTypes = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/bmp']);

export async function thumbnail(bytes, type) {
    if (!coverTypes.has(type) || bytes.length > 12 * 1024 * 1024) return null;
    try {
        const bitmap = await createImageBitmap(new Blob([bytes], { type }));
        try {
            const scale = Math.min(1, 420 / bitmap.width, 630 / bitmap.height);
            const canvas = document.createElement('canvas');
            canvas.width = Math.max(1, Math.round(bitmap.width * scale));
            canvas.height = Math.max(1, Math.round(bitmap.height * scale));
            canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
            const cover = canvas.toDataURL('image/webp', 0.87);
            return cover.startsWith('data:image/webp;base64,') ? cover.slice('data:image/webp;base64,'.length) : null;
        } finally {
            bitmap.close();
        }
    } catch {
        return null;
    }
}

export function normalizeText(text = '') {
    return text.replace(/\s+/gu, ' ').trim();
}

export function addBlock(blocks, kind, text) {
    if (!text.trim()) return;

    let start = 0;
    while (text.length - start > MAX_PROSE_LENGTH) {
        const limit = start + MAX_PROSE_LENGTH;
        const midpoint = start + MAX_PROSE_LENGTH / 2;
        let boundary = limit;
        while (boundary > midpoint && !/\s/u.test(text[boundary - 1])) {
            boundary -= 1;
        }
        if (boundary === midpoint) {
            boundary = limit;
            if (/[\uD800-\uDBFF]/.test(text[boundary - 1])) {
                boundary -= 1;
            }
        }
        blocks.push({ kind, text: text.slice(start, boundary) });
        start = boundary;
    }
    blocks.push({ kind, text: text.slice(start) });
}
