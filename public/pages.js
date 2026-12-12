const tags = { title: 'h2', subtitle: 'h3', paragraph: 'p', quote: 'blockquote', verse: 'p', space: 'div' };

function words(value) {
  return value.toLowerCase().replace(/[^\p{L}\p{N}+]+/gu, ' ').trim();
}

function headingText(value) {
  return value.toLowerCase().replace(/[–—−]/g, '-');
}

// Keep offsets in the original block array. Older FB2 imports often have
// the title, author and subtitle combined into a single heading.
export function titlePage(book, blocks) {
  if (book.format === 'txt') return null;
  const title = words(book.title);
  const author = words(book.author);
  let displayAuthor = book.author;
  const byline = line => {
    const parts = words(line).split(' ');
    const names = author.split(' ');
    return author && (words(line) === author || (parts.length >= 2 && parts.every(word => names.includes(word))));
  };
  let end = 0;
  let subtitle = '';
  while (end < Math.min(4, blocks.length)) {
    const { kind, text, chapter } = blocks[end];
    if (kind === 'space') { end++; continue; }
    if (!['title', 'paragraph', 'subtitle'].includes(kind)) break;
    if (chapter && words(chapter) !== title && words(text) !== title) break;
    if (words(text) === title || byline(text)) {
      end++;
      continue;
    }
    const at = headingText(text).indexOf(headingText(book.title));
    if (kind !== 'title' || at < 0 || !title) break;
    const before = text.slice(0, at).trim();
    let after = text.slice(at + book.title.length).replace(/^[\s.:—–-]+/, '');
    if (before && !byline(before)) {
      // Some editions put a different spelling or an additional author here.
      if (after || title.length < 3 || !/\s/.test(before) || before.length > 150 ||
          /^(?:chapter|part|глава|часть|\d+)[\s.:]/i.test(before)) break;
      if (before.length > 60) subtitle = before;
      else displayAuthor = before;
    }
    if (after && !byline(after)) {
      if (subtitle || (!before && !/^[.:—–-]/.test(text.slice(book.title.length).trim()))) break;
      if (author && after.toLowerCase().endsWith(book.author.toLowerCase())) after = after.slice(0, -book.author.length).trim();
      subtitle = after;
    }
    end++;
  }
  const epigraph = [];
  for (let i = end; i < blocks.length && blocks[i].kind === 'quote' && !blocks[i].chapter; i++) {
    epigraph.push(blocks[i].text);
    if (epigraph.length > 6 || epigraph.join(' ').length > 320) {
      epigraph.length = 0;
      break;
    }
  }
  end += epigraph.length;
  while (blocks[end]?.kind === 'space') end++;
  return { title: book.title, author: displayAuthor, subtitle, epigraph, end };
}

export function bookContents(blocks, front) {
  const entries = [];
  const start = front?.end ?? 0;
  const hasNavigation = blocks.some((block, index) => index >= start && block.chapter);
  for (let position = start; position < blocks.length; position++) {
    const { kind, text, chapter, level } = blocks[position];
    if (hasNavigation ? !chapter : kind !== 'title' && kind !== 'subtitle') continue;
    entries.push({ position, label: chapter || text, level: level ?? Number(kind === 'subtitle') });
  }
  if (front && entries.length) entries.unshift({ position: -1, label: 'Title page', level: 0, page: 0 });
  return entries;
}

// Keep long books out of a single, extremely wide multicolumn layout.
function sectionsOf(blocks, start) {
  const sections = [];
  let length = 0;
  for (let i = start; i < blocks.length; i++) {
    const { kind, text } = blocks[i];
    const full = i - start >= 150 || length >= 48000;
    if (full && kind !== 'space' && !['title', 'subtitle'].includes(blocks[i - 1].kind)) {
      sections.push({ start, end: i });
      start = i;
      length = 0;
    }
    length += text.length;
  }
  if (start < blocks.length) sections.push({ start, end: blocks.length });
  return sections;
}

function renderSection(track, blocks, section) {
  const content = document.createDocumentFragment();
  for (let i = section.start; i < section.end; i++) {
    const { kind, text, chapter, level } = blocks[i];
    if (kind === 'space' && (i === section.end - 1 || blocks[i + 1].kind === 'title')) continue;
    const element = document.createElement(tags[kind] || 'p');
    element.className = kind;
    if (chapter ? !level : kind === 'title') element.classList.add('chapter-start');
    element.dataset.position = i;
    element.textContent = text;
    content.append(element);
  }
  track.replaceChildren(content);
}

// A paragraph may span several columns. Use the actual line fragments to
// locate its first visible character, even across a change of typeface.
function columnAt(node, offset, left, stride) {
  const range = document.createRange();
  range.setStart(node, offset);
  range.setEnd(node, offset + 1);
  const rect = range.getClientRects()[0];
  return rect ? Math.floor((rect.left - left + 1) / stride) : 0;
}

function firstTextOnPage(track, column, stride) {
  const left = track.getBoundingClientRect().left;
  for (const element of track.children) {
    const node = element.firstChild;
    if (!node) continue;
    const last = element.getClientRects();
    if (last[last.length - 1].left < left + column * stride - 1) continue;
    let low = 0;
    let high = node.length - 1;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (columnAt(node, mid, left, stride) < column) low = mid + 1;
      else high = mid;
    }
    return { position: Number(element.dataset.position), offset: low };
  }
  return { position: Number(track.lastElementChild.dataset.position), offset: 0 };
}

export function layoutBook(track, blocks, anchor) {
  const { front, contents } = anchor;
  const title = document.getElementById('title-page');
  track.hidden = false;
  title.hidden = true;
  const width = track.parentElement.clientWidth;
  track.style.width = width + 'px';
  const stride = width + parseFloat(getComputedStyle(track).columnGap);
  const sections = sectionsOf(blocks, front?.end ?? 0);
  let pageCount = front ? 1 : 0;
  let nextHeading = contents[0]?.position === -1 ? 1 : 0;
  let active;
  track.style.transform = '';
  for (const section of sections) {
    renderSection(track, blocks, section);
    section.firstPage = pageCount;
    pageCount += 1 + Math.round((track.scrollWidth - width) / stride);
    // Measure headings while the section is mounted. Opening the contents
    // later needs no second pagination pass, even for long books.
    const left = track.getBoundingClientRect().left;
    while (nextHeading < contents.length && contents[nextHeading].position < section.end) {
      const entry = contents[nextHeading++];
      const heading = track.querySelector('[data-position="' + entry.position + '"]');
      entry.page = section.firstPage + (heading?.firstChild ? columnAt(heading.firstChild, 0, left, stride) : 0);
    }
    if (section.start <= anchor.position) active = section;
  }
  let initialPage = 0;
  if (active && !anchor.atTitle) {
    if (active !== sections.at(-1)) renderSection(track, blocks, active);
    const node = track.querySelector('[data-position="' + anchor.position + '"]')?.firstChild;
    const offset = node ? Math.min(anchor.offset, node.length - 1) : 0;
    const column = node ? columnAt(node, offset, track.getBoundingClientRect().left, stride) : 0;
    initialPage = active.firstPage + column;
    track.style.transform = 'translateX(' + (-column * stride) + 'px)';
  } else {
    active = null;
    title.hidden = false;
    track.hidden = true;
  }

  function show(index) {
    title.hidden = !front || index !== 0;
    track.hidden = !title.hidden;
    if (!title.hidden) return { position: 0, offset: 0 };
    const section = sections.findLast(item => item.firstPage <= index);
    if (section !== active) {
      renderSection(track, blocks, section);
      active = section;
    }
    const column = index - section.firstPage;
    track.style.transform = 'translateX(' + (-column * stride) + 'px)';
    return firstTextOnPage(track, column, stride);
  }

  return { pageCount, initialPage, show };
}
