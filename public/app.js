import { parseBook, readBookCover } from './book-formats.js';
import { bookContents, layoutBook, titlePage } from './pages.js';
import { maxBookSize } from './zip.mjs';

const $ = (id) => document.getElementById(id);
const appTitle = document.title;
const shelf = $('book-shelf');
const libraryView = $('library-view');
const readerView = $('reader-view');
const readingArea = $('reading-area');
const track = $('page-columns');
const pageNumber = $('page-number');
const settingsPanel = $('reading-tools');
const settingsButton = $('settings-button');
const readerTitle = $('reader-title');
const contentsPanel = $('contents-panel');
const contentsList = $('contents-list');
const search = $('book-search');
const sort = $('sort-books');
const statusMessage = $('status-message');
const bookMenu = $('book-menu');
const deleteDialog = $('delete-dialog');
const importDialog = $('import-dialog');
const sections = { all: 'All Books', reading: 'Reading', later: 'To Read', finished: 'Finished', favorites: 'Favorites', trash: 'Trash' };
const emptyMessages = {
  all: 'Add a book or drop TXT, FB2, EPUB, and ZIP files in the books folder.',
  reading: 'Books you start reading will appear here.',
  later: 'Your unopened books will appear here.',
  finished: 'Books you finish will appear here.',
  favorites: 'Right-click a book and choose “Add to Favorites”.',
  trash: 'Trash is empty.',
};
const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
const favorites = new Set();
const genres = new Map();
const badFolderFiles = new Map();
let dismissedIssues = new Map();
const changingBooks = new Set();
let folderIssues = new Map();
let manualIssue;
let menuAnchor;
let books = [];
let settings = { theme: 'day', fontFamily: 'sans', fontSize: 18, orientation: 'portrait' };
let section = 'all';
let reader = null;
let opening = false;
let closing = false;
let folderScan;
let retrying = false;
let settingsWrite = Promise.resolve();
let noticeTimer;

async function request(path, method = 'GET', body, keepalive = false) {
  const json = body !== undefined && !(body instanceof FormData);
  const response = await fetch(path, {
    method,
    headers: json ? { 'Content-Type': 'application/json' } : undefined,
    body: json ? JSON.stringify(body) : body,
    keepalive,
  });
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(data.error || 'Could not complete the request.');
    error.status = response.status;
    throw error;
  }
  return data;
}

function showNotice(message, error = false, duration = error ? 5000 : 2000) {
  clearTimeout(noticeTimer);
  statusMessage.hidden = false;
  statusMessage.dataset.error = String(error);
  statusMessage.textContent = message;
  if (duration) noticeTimer = setTimeout(() => { statusMessage.hidden = true; }, duration);
}

// Fall back to the old browser profile when upgrading a source installation.
function preference(key) {
  if (window.chrome?.webview) return null;
  try {
    return localStorage.getItem('fein.' + key);
  } catch {
    return null;
  }
}

function makeElement(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function icon(name) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  const use = document.createElementNS(ns, 'use');
  use.setAttribute('href', '#' + name);
  svg.setAttribute('aria-hidden', 'true');
  svg.append(use);
  return svg;
}

function statusOf(book) {
  if (book.trashed) return 'trash';
  if (book.readingStatus) return book.readingStatus;
  if (book.finished) return 'finished';
  return book.lastReadAt ? 'reading' : 'later';
}

function cardIndex(id) {
  return [...shelf.children].findIndex(item => item.firstChild.dataset.bookId === id);
}

function focusCard(index) {
  const next = index >= 0 ? shelf.children[Math.min(index, shelf.children.length - 1)] : null;
  (next?.querySelector('.book-card') || document.querySelector('[data-section="' + section + '"]'))
    .focus({ preventScroll: true });
}

function toggleFavorite(book) {
  const favorite = !favorites.has(book.id);
  return changeBook(book, 'favorite', { favorite }, favorite ? 'Added to Favorites.' : 'Removed from Favorites.');
}

async function changeBook(book, action, changes, message) {
  if (changingBooks.has(book.id)) return;
  changingBooks.add(book.id);
  const from = section;
  const index = cardIndex(book.id);
  try {
    const { book: updated } = await request('/api/books/' + book.id + '/' + action, 'PATCH', changes);
    const fields = { trashed: updated.trashed };
    if (action === 'status') Object.assign(fields, { readingStatus: updated.readingStatus, finished: updated.finished });
    if (action === 'favorite') {
      fields.favorite = updated.favorite;
      if (updated.favorite) favorites.add(updated.id);
      else favorites.delete(updated.id);
    }
    books = books.map(entry => entry.id === updated.id ? { ...entry, ...fields } : entry);
    renderLibrary();
    if (section === from && !libraryView.hidden) focusCard(index);
    showNotice(message);
  } catch (error) {
    showNotice(error.message, true);
  } finally {
    changingBooks.delete(book.id);
  }
}

function setTrash(book) {
  return changeBook(book, 'trash', { trashed: !book.trashed },
    book.trashed ? 'Book restored.' : 'Moved to Trash.');
}

function closeBookMenu(restoreFocus = false) {
  if (bookMenu.hidden) return;
  bookMenu.hidden = true;
  if (restoreFocus && menuAnchor?.isConnected) menuAnchor.focus({ preventScroll: true });
  menuAnchor = null;
}

function menuAction(symbol, label, action) {
  const button = makeElement('button');
  button.type = 'button';
  button.tabIndex = -1;
  button.setAttribute('role', 'menuitem');
  button.append(icon(symbol), label);
  button.addEventListener('click', () => {
    closeBookMenu(true);
    action();
  });
  return button;
}

function showBookMenu(event) {
  const card = event.target.closest('.book-card');
  const book = books.find(entry => entry.id === card?.dataset.bookId);
  if (!book) return;
  event.preventDefault();
  menuAnchor = card;
  const current = statusOf(book);
  const info = makeElement('p', 'menu-info', sections[current]);
  info.append(makeElement('span', '', book.format.toUpperCase()));
  bookMenu.replaceChildren(info);
  if (book.trashed) {
    bookMenu.append(menuAction('restore', 'Restore', () => setTrash(book)), makeElement('p', '', 'Restore to'));
  } else {
    const readLabel = book.position != null && !book.finished ? 'Continue reading' : 'Read';
    bookMenu.append(menuAction('back', readLabel, () => openBook(book.id)));
  }
  const actions = { finished: 'Mark as finished', reading: 'Mark as reading', later: 'Read later' };
  for (const status of book.trashed ? ['later', 'reading', 'finished'] : Object.keys(actions)) {
    if (status === current) continue;
    const label = book.trashed ? sections[status] : actions[status];
    const message = status === 'later' ? 'Saved for later.' : 'Moved to ' + sections[status] + '.';
    bookMenu.append(menuAction(status, label, () => changeBook(book, 'status', { status }, message)));
  }
  if (book.trashed) {
    bookMenu.append(menuAction('trash', 'Delete permanently…', () => confirmDelete(book)));
  } else {
    const label = favorites.has(book.id) ? 'Remove from Favorites' : 'Add to Favorites';
    bookMenu.append(menuAction('heart', label, () => toggleFavorite(book)),
      menuAction('trash', 'Move to Trash', () => setTrash(book)));
  }
  bookMenu.hidden = false;
  bookMenu.scrollTop = 0;
  const rect = card.getBoundingClientRect();
  const x = event.clientX || rect.left + 12;
  const y = event.clientY || rect.top + 12;
  bookMenu.style.left = Math.max(8, Math.min(x, innerWidth - bookMenu.offsetWidth - 8)) + 'px';
  bookMenu.style.top = Math.max(8, Math.min(y, innerHeight - bookMenu.offsetHeight - 8)) + 'px';
  bookMenu.querySelector('button').focus({ preventScroll: true });
}

async function confirmDelete(book) {
  try {
    const { token, name, member, remaining } = await request('/api/books/' + book.id + '/deletion');
    if (deleteDialog.open || !books.some(entry => entry.id === book.id && entry.trashed)) return;
    deleteDialog.dataset.bookId = book.id;
    deleteDialog.dataset.token = token;
    $('delete-name').textContent = book.title;
    $('delete-path').textContent = 'books/' + name + (member ? ' → ' + member : '');
    const action = member
      ? 'This permanently removes the book from the ZIP. Other files in the archive will be kept.'
      : 'This permanently deletes the file shown above from disk.';
    $('delete-description').textContent = action + (remaining
      ? ' Another copy will remain in Trash with your reading progress.'
      : ' Your reading progress will also be deleted.');
    $('delete-error').hidden = true;
    deleteDialog.showModal();
  } catch (error) {
    showNotice(error.message, true);
    importBookFolder();
  }
}

async function deleteFromTrash() {
  const id = deleteDialog.dataset.bookId;
  if (changingBooks.has(id)) return;
  changingBooks.add(id);
  const index = cardIndex(id);
  $('confirm-delete').disabled = $('cancel-delete').disabled = true;
  try {
    const { cleaned, remaining } = await request('/api/books/' + id, 'DELETE', { token: deleteDialog.dataset.token });
    if (!remaining) {
      books = books.filter(book => book.id !== id);
      favorites.delete(id);
      genres.delete(id);
    }
    deleteDialog.close();
    renderLibrary();
    focusCard(index);
    const message = remaining ? 'Copy deleted. Another copy is still in Trash.' : 'Book deleted.';
    showNotice(cleaned ? message : 'Book deleted. Cache cleanup will retry at startup.');
    importBookFolder();
  } catch (error) {
    $('delete-error').textContent = error.message || 'Could not delete the book.';
    $('delete-error').hidden = false;
  } finally {
    changingBooks.delete(id);
    $('confirm-delete').disabled = $('cancel-delete').disabled = false;
  }
}

function makeBookCard(book) {
  const status = statusOf(book);
  const title = book.title;
  const author = book.author || 'Unknown author';
  const card = makeElement('button', 'book-card');
  card.type = 'button';
  const label = [title, author, sections[status], book.format.toUpperCase()];
  if (favorites.has(book.id)) label.push('Favorite');
  card.setAttribute('aria-label', label.join(', '));
  card.setAttribute('aria-keyshortcuts', 'Shift+F10');
  if (book.trashed) card.setAttribute('aria-haspopup', 'menu');
  card.addEventListener('click', book.trashed ? showBookMenu : () => openBook(book.id));
  card.dataset.bookId = book.id;

  const cover = makeElement('span', 'cover');
  const tones = ['green', 'blue', 'rust', 'ochre'];
  const hue = [...title].reduce((sum, char) => sum + char.codePointAt(0), 0);
  cover.dataset.tone = tones[hue % tones.length];
  cover.setAttribute('aria-hidden', 'true');
  if (book.hasCover) {
    const image = makeElement('img', 'cover-image');
    image.alt = '';
    image.loading = 'lazy';
    image.decoding = 'async';
    image.addEventListener('load', () => cover.classList.add('has-art'));
    image.src = '/api/books/' + book.id + '/cover';
    cover.append(image);
  }
  cover.append(makeElement('span', 'cover-title', title));
  card.append(cover, makeElement('span', 'card-name', title), makeElement('span', 'card-author', author));
  const item = makeElement('li');
  item.append(card);
  return item;
}

function compareBooks(a, b) {
  const key = sort.value;
  const byTitle = collator.compare(a.title, b.title);
  if (key === 'title') return byTitle;
  if (key === 'reverseTitle') return -byTitle;
  if (key === 'author' || key === 'genre') {
    const first = key === 'author' ? a.author : genres.get(a.id);
    const second = key === 'author' ? b.author : genres.get(b.id);
    if (!first || !second) return Number(Boolean(second)) - Number(Boolean(first)) || byTitle;
    return collator.compare(first, second) || byTitle;
  }
  return (b[key] || '').localeCompare(a[key] || '') || byTitle;
}

function renderLibrary() {
  closeBookMenu();
  const groups = { all: [], reading: [], later: [], finished: [], favorites: [], trash: [] };
  for (const book of books) {
    groups[statusOf(book)].push(book);
    if (!book.trashed) {
      groups.all.push(book);
      if (favorites.has(book.id)) groups.favorites.push(book);
    }
  }
  for (const button of document.querySelectorAll('[data-section]')) {
    const name = button.dataset.section;
    button.setAttribute('aria-pressed', String(name === section));
    button.querySelector('span').textContent = groups[name].length || '';
  }
  if (genres.size && !sort.querySelector('[value="genre"]')) sort.add(new Option('Genre', 'genre'));
  const query = search.value.trim().toLowerCase();
  const visible = groups[section].filter(book =>
    book.title.toLowerCase().includes(query) || book.author.toLowerCase().includes(query)
  ).sort(compareBooks);

  $('library-title').textContent = sections[section];
  $('book-count').textContent = visible.length + (visible.length === 1 ? ' book' : ' books');
  shelf.replaceChildren(...visible.map(makeBookCard));
  $('empty-state').hidden = visible.length > 0;
  $('empty-state').textContent = query ? 'No books match your search.' : emptyMessages[section];
}

function addToLibrary(book, index = books.findIndex(entry => entry.id === book.id)) {
  if (index >= 0) {
    if (!book.hasCover || books[index].hasCover) return false;
    books[index] = { ...books[index], hasCover: true };
    return true;
  }
  if (book.favorite ?? preference('favorite.' + book.id)) favorites.add(book.id);
  const genre = book.genre || preference('genre.' + book.id);
  if (genre) genres.set(book.id, genre);
  books.push(book);
  return true;
}

async function readFolderFile({ id, name }) {
  const response = await fetch('/api/book-folder/' + id);
  if (!response.ok) throw new Error('Could not read the file from the books folder.');
  return new File([await response.blob()], name);
}

async function importFolderFile(source) {
  const file = await readFolderFile(source);
  let parsed;
  try {
    parsed = await parseBook(file);
  } catch (error) {
    badFolderFiles.set(source.id, error.message);
    throw error;
  }
  const body = { ...parsed, sourceId: source.id };
  try {
    return await request('/api/books', 'POST', body);
  } catch (error) {
    // Saving a folder entry is idempotent, including when a response was lost.
    if (error.status && error.status < 500) throw error;
    return request('/api/books', 'POST', body);
  }
}

async function backfillCovers(sources) {
  const byBook = new Map();
  for (const source of sources) {
    if (!byBook.has(source.bookId)) byBook.set(source.bookId, []);
    byBook.get(source.bookId).push(source);
  }

  let changed = false;
  for (const [id, candidates] of byBook) {
    let cover = null;
    let sourceId;
    let complete = true;
    for (const source of candidates) {
      try {
        cover = await readBookCover(await readFolderFile(source));
        sourceId = source.id;
        if (cover) break;
      } catch {
        complete = false;
      }
    }
    if (!cover && (!complete || !sourceId)) continue;
    try {
      const { book } = await request('/api/books/' + id + '/cover', 'PATCH', { sourceId, cover });
      books = books.map(entry => entry.id === id ? { ...entry, hasCover: book.hasCover } : entry);
      changed = changed || book.hasCover;
    } catch {
      // The book or its source may change while the cover is being read.
    }
  }
  return changed;
}

function loadDismissedIssues() {
  try {
    return new Map(settings.dismissedImports ?? JSON.parse(preference('dismissedImports') || '[]'));
  } catch {
    return new Map();
  }
}

function saveDismissedIssues() {
  updateSettings({ dismissedImports: [...dismissedIssues] });
}

function dismissImportDetails() {
  if (retrying) return;
  for (const [id, issue] of folderIssues) dismissedIssues.set(id, issue.reason);
  saveDismissedIssues();
  folderIssues.clear();
  manualIssue = null;
  statusMessage.hidden = true;
  renderImportDetails();
}

function renderImportDetails() {
  const entries = [...folderIssues.values()];
  if (manualIssue) entries.push(manualIssue);
  const trigger = $('import-details');
  trigger.hidden = !entries.length;
  trigger.textContent = 'Import details (' + entries.length + ')';
  if (!retrying) {
    $('retry-result').textContent = '';
    if (!entries.length && importDialog.open) importDialog.close();
  }
  $('import-results').replaceChildren(...entries.map(({ name, reason }) => {
    const item = makeElement('li');
    item.append(makeElement('strong', '', name), makeElement('span', '', reason));
    return item;
  }));
}

const folderProgressMessage = 'Importing books from the books folder…';

function importBookFolder() {
  if (folderScan || retrying || document.hidden || $('add-book').disabled) return;
  folderScan = scanBookFolder().finally(() => { folderScan = null; });
}

async function scanBookFolder(initial) {
  try {
    const previous = new Set(books.map(book => book.id));
    const { books: present, files, covers, skipped } = initial ?? await request('/api/book-folder');
    const ids = new Set(present.map(book => book.id));
    // Keep books added through the picker while this scan was in flight.
    const before = books.length;
    books = books.filter(book => ids.has(book.id) || !previous.has(book.id));
    const indices = new Map(books.map((book, index) => [book.id, index]));
    let changed = Boolean(initial) || before !== books.length;
    for (const book of present) changed = addToLibrary(book, indices.get(book.id) ?? -1) || changed;
    if (changed) renderLibrary();
    const pending = [];
    const issues = new Map(skipped.map(issue => [issue.id, issue]));
    let added = 0;
    let shelfChanged = false;
    for (const file of files) {
      const reason = badFolderFiles.get(file.id);
      if (reason) issues.set(file.id, { name: file.source, reason });
      else pending.push(file);
    }
    if (!retrying && pending.some(file => !folderIssues.has(file.id) && !dismissedIssues.has(file.id))) {
      showNotice(folderProgressMessage, false, 0);
    }
    for (const file of pending) {
      try {
        const { book, added: created } = await importFolderFile(file);
        if (book) {
          shelfChanged = addToLibrary(book) || shelfChanged;
          if (created) added++;
          else if (book.sourceId !== file.id) issues.set(file.id, { name: file.source, reason: 'Already imported.' });
        }
      } catch (error) {
        issues.set(file.id, { name: file.source, reason: error.message || 'This file could not be imported.' });
      }
    }
    // A source ID includes the path, size, modification time and ZIP entry.
    // A changed file or a different failure should be reported again.
    const previousSize = dismissedIssues.size;
    for (const [id, reason] of dismissedIssues) {
      if (issues.get(id)?.reason === reason) issues.delete(id);
      else dismissedIssues.delete(id);
    }
    if (previousSize !== dismissedIssues.size) saveDismissedIssues();
    const newIssues = [...issues].filter(([id, issue]) => folderIssues.get(id)?.reason !== issue.reason).length;
    const reportChanged = newIssues || issues.size !== folderIssues.size;
    folderIssues = issues;
    if (reportChanged) renderImportDetails();
    if (shelfChanged) renderLibrary();
    if (!retrying && (added || newIssues)) {
      const imported = added ? `Imported ${added} ${added === 1 ? 'book' : 'books'}.` : '';
      const skipped = newIssues ? `Skipped ${newIssues} ${newIssues === 1 ? 'file' : 'files'}. See Import details.` : '';
      showNotice([imported, skipped].filter(Boolean).join(' '), !added, 5000);
    } else if (statusMessage.textContent === folderProgressMessage) {
      statusMessage.hidden = true;
    }
    if (covers.length && await backfillCovers(covers)) renderLibrary();
    return true;
  } catch {
    if (statusMessage.textContent === folderProgressMessage) statusMessage.hidden = true;
    return false;
  }
}

async function retryImports() {
  if (retrying) return;
  retrying = true;
  $('retry-import').disabled = $('close-import').disabled = true;
  const result = $('retry-result');
  result.textContent = 'Checking files…';
  try {
    await folderScan;
    for (const id of folderIssues.keys()) badFolderFiles.delete(id);
    if (manualIssue) await addSelectedBook(manualIssue.file);
    const checked = await scanBookFolder();
    const remaining = folderIssues.size + (manualIssue ? 1 : 0);
    if (!checked) result.textContent = 'Could not check the books folder. Try again.';
    else if (remaining) result.textContent = `Retry complete. ${remaining} ${remaining === 1 ? 'file' : 'files'} skipped.`;
    else showNotice('No import issues remaining.');
  } finally {
    retrying = false;
    $('retry-import').disabled = $('close-import').disabled = false;
    if (!folderIssues.size && !manualIssue) renderImportDetails();
    else $('close-import').focus();
  }
}

function applySettings() {
  document.documentElement.dataset.theme = settings.theme;
  const night = settings.theme === 'night';
  for (const button of document.querySelectorAll('.theme-toggle')) {
    button.title = night ? 'Switch to light mode' : 'Switch to dark mode';
    button.setAttribute('aria-label', button.title);
    button.querySelector('use').setAttribute('href', night ? '#sun' : '#moon');
  }
  readerView.dataset.orientation = settings.orientation;
  readerView.style.setProperty('--text-size', settings.fontSize + 'px');
  const fallback = settings.fontFamily === 'serif' ? 'serif' : 'sans-serif';
  readerView.style.setProperty('--book-font', '"' + $('font-family').value + '", ' + fallback);
  $('font-size').textContent = settings.fontSize + ' px';
  $('page-orientation').value = settings.orientation;
  $('smaller-type').disabled = settings.fontSize <= 14;
  $('larger-type').disabled = settings.fontSize >= 40;
}

function updateSettings(changes) {
  settings = { ...settings, ...changes };
  applySettings();
  if (reader && !changes.theme && !changes.dismissedImports) reflow();
  const updated = settings;
  settingsWrite = settingsWrite.then(() => request('/api/settings', 'PUT', updated)).catch(() => {
    showNotice('Could not save your settings. Check the local reader connection.', true);
  });
}

function showTools(open) {
  if (open) showContents(false);
  settingsPanel.hidden = !open;
  settingsButton.setAttribute('aria-expanded', String(open));
}

function showTitlePage(front) {
  $('title-name').textContent = front?.title || '';
  $('title-author').textContent = front?.author || '';
  $('title-subtitle').textContent = front?.subtitle || '';
  $('title-epigraph').replaceChildren(...(front?.epigraph || []).map(text => makeElement('p', '', text)));
}

function showContents(open) {
  contentsPanel.hidden = !open;
  readerTitle.setAttribute('aria-expanded', String(open));
  if (!open) return;
  showTools(false);
  const { contents, pageIndex, position } = reader;
  const current = contents.findLastIndex(entry =>
    entry.page < pageIndex || (entry.page === pageIndex && entry.position <= position)
  );
  contentsList.replaceChildren(...contents.map(({ label, level, page, position }, index) => {
    const item = makeElement('li');
    const button = makeElement('button');
    button.type = 'button';
    button.style.setProperty('--level', level);
    if (current === index) button.setAttribute('aria-current', 'location');
    button.append(makeElement('span', '', label), makeElement('span', 'chapter-page', page + 1));
    button.addEventListener('click', () => {
      showContents(false);
      goToPage(page, position);
      readingArea.focus({ preventScroll: true });
    });
    item.append(button);
    return item;
  }));
  const selected = contentsList.children[Math.max(0, current)].firstChild;
  selected.focus({ preventScroll: true });
  contentsList.scrollTop = selected.offsetTop - (contentsList.clientHeight - selected.offsetHeight) / 2;
}

async function toggleFullscreen() {
  showContents(false);
  showTools(false);
  readingArea.focus({ preventScroll: true });
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await readerView.requestFullscreen({ navigationUI: 'hide' });
  } catch {
    showNotice('Full screen is unavailable in this window.', true);
  }
}

function updatePageControls() {
  const { pageIndex, layout, finished } = reader;
  const last = pageIndex === layout.pageCount - 1;
  $('previous-page').disabled = pageIndex === 0;
  $('next-label').textContent = last ? (finished ? 'Library' : 'Finish') : 'Next';
  $('next-page').title = last ? (finished ? 'Back to library' : 'Mark as finished') : 'Next page (→)';
  $('next-page').setAttribute('aria-label', last ? $('next-page').title : 'Next page');
  $('next-arrow').hidden = last;
  pageNumber.value = pageIndex + 1;
  pageNumber.style.width = Math.max(5, String(layout.pageCount).length + 3) + 'ch';
  $('page-count').textContent = 'of ' + layout.pageCount;
}

let resizeTimer;
function reflow() {
  clearTimeout(resizeTimer);
  if (!reader) return;
  reader.layout = layoutBook(track, reader.blocks, reader);
  reader.pageIndex = reader.layout.initialPage;
  updatePageControls();
  if (!contentsPanel.hidden) showContents(true);
}

function scheduleReflow() {
  clearTimeout(resizeTimer);
  if (reader) resizeTimer = setTimeout(reflow, 100);
}
window.addEventListener('resize', scheduleReflow);
document.addEventListener('fullscreenchange', scheduleReflow);

function saveProgress(session) {
  const { position, offset, finished } = session;
  const location = session.atTitle ? 'title' : position + ':' + offset;
  const key = location + ':' + finished;
  if (session.progressKey === key) return session.write;
  session.progressKey = key;
  session.write = session.write.then(async () => {
    const { book } = await request('/api/books/' + session.id + '/progress', 'PATCH', { position, location, finished }, true);
    books = books.map(entry => entry.id === book.id
      ? { ...entry, position: book.position, finished: book.finished, readingStatus: book.readingStatus, lastReadAt: book.lastReadAt }
      : entry);
  }).catch(() => {
    if (session.progressKey === key) session.progressKey = '';
    showNotice('Could not save your place. Check the local reader connection.', true);
  });
  return session.write;
}

async function openBook(id) {
  if (opening || closing) return;
  opening = true;
  try {
    const details = await request('/api/books/' + id);
    const { book, source } = details;
    let { blocks } = details;
    if (source) {
      showNotice('Opening book…', false, 0);
      const parsed = await parseBook(await readFolderFile(source));
      await request('/api/books', 'POST', { ...parsed, sourceId: source.id, cacheFor: id });
      blocks = parsed.blocks;
    }
    const position = Math.min(book.position ?? 0, blocks.length - 1);
    const saved = book.location ?? preference('location.' + id) ?? '';
    const [savedBlock, savedOffset] = saved.split(':').map(Number);
    const offset = savedBlock === position && savedOffset > 0 ? savedOffset : 0;
    const front = titlePage(book, blocks);
    const atTitle = Boolean(front && (book.position == null || position < front.end || (position === 0 && saved === 'title')));
    const contents = bookContents(blocks, front);
    reader = { id, blocks, front, contents, atTitle, position, offset, finished: book.finished, write: Promise.resolve() };
    showTitlePage(front);
    readerTitle.textContent = book.title;
    readerTitle.disabled = !contents.length;
    readerTitle.title = contents.length ? 'Table of contents' : book.title;
    readerTitle.setAttribute('aria-label', contents.length ? 'Table of contents — ' + book.title : book.title);
    document.title = book.title + ' · ' + appTitle;
    libraryView.hidden = true;
    readerView.hidden = false;
    statusMessage.hidden = true;
    reflow();
    readingArea.focus({ preventScroll: true });
    saveProgress(reader);
  } catch (error) {
    reader = null;
    libraryView.hidden = false;
    readerView.hidden = true;
    showNotice(error.message || 'Could not open this book.', true);
    if (error.status === 404 || error.status === 409) importBookFolder();
  } finally {
    opening = false;
  }
}

async function closeBook() {
  const session = reader;
  if (!session) return;
  closing = true;
  reader = null;
  showContents(false);
  contentsList.replaceChildren();
  showTools(false);
  if (document.fullscreenElement === readerView) await document.exitFullscreen().catch(() => {});
  readerView.hidden = true;
  libraryView.hidden = false;
  track.replaceChildren();
  document.title = appTitle;
  await saveProgress(session);
  closing = false;
  renderLibrary();
  (shelf.querySelector('[data-book-id="' + session.id + '"]') || document.querySelector('[data-section="' + section + '"]')).focus();
}

function goToPage(index, chapter) {
  if (!reader || index < 0 || index >= reader.layout.pageCount || (index === reader.pageIndex && chapter === undefined)) return;
  const location = reader.layout.show(index);
  reader.pageIndex = index;
  reader.atTitle = Boolean(reader.front && index === 0);
  reader.position = chapter >= 0 ? chapter : location.position;
  reader.offset = chapter >= 0 ? 0 : location.offset;
  updatePageControls();
  saveProgress(reader);
}

for (const button of document.querySelectorAll('[data-section]')) {
  button.addEventListener('click', () => {
    section = button.dataset.section;
    renderLibrary();
  });
}
for (const button of document.querySelectorAll('.theme-toggle')) {
  button.addEventListener('click', () => updateSettings({ theme: settings.theme === 'day' ? 'night' : 'day' }));
}

sort.addEventListener('change', renderLibrary);
search.addEventListener('input', renderLibrary);
shelf.addEventListener('contextmenu', showBookMenu);
shelf.addEventListener('keydown', event => {
  if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) showBookMenu(event);
});
bookMenu.addEventListener('keydown', event => {
  if (event.key === 'Escape' || event.key === 'Tab') {
    if (event.key === 'Escape') event.preventDefault();
    closeBookMenu(true);
  } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    const items = [...bookMenu.querySelectorAll('button')];
    const direction = event.key === 'ArrowDown' ? 1 : -1;
    const index = items.indexOf(document.activeElement);
    items[(index + direction + items.length) % items.length].focus({ preventScroll: true });
  }
});
document.addEventListener('pointerdown', event => {
  if (!bookMenu.contains(event.target)) closeBookMenu();
});
window.addEventListener('scroll', () => closeBookMenu(true));
window.addEventListener('resize', () => closeBookMenu(true));
$('import-details').addEventListener('click', () => {
  statusMessage.hidden = true;
  importDialog.showModal();
});
$('retry-import').addEventListener('click', retryImports);
$('close-import').addEventListener('click', dismissImportDetails);
importDialog.addEventListener('cancel', event => {
  event.preventDefault();
  dismissImportDetails();
});
$('confirm-delete').addEventListener('click', deleteFromTrash);
$('cancel-delete').addEventListener('click', () => deleteDialog.close());
deleteDialog.addEventListener('cancel', event => {
  if (changingBooks.has(deleteDialog.dataset.bookId)) event.preventDefault();
});
$('add-book').addEventListener('click', () => $('book-file').click());
$('book-file').addEventListener('change', event => {
  const file = event.target.files[0];
  event.target.value = '';
  if (file) addSelectedBook(file);
});

async function addSelectedBook(file) {
  $('add-book').disabled = true;
  if (!retrying) showNotice('Adding book…');
  try {
    if (file.size > maxBookSize) throw new Error('The book exceeds the 64 MiB import limit.');
    const imported = await parseBook(file);
    const form = new FormData();
    form.set('book', new Blob([JSON.stringify(imported)], { type: 'application/json' }));
    form.set('file', file);
    const { book, added } = await request('/api/books', 'POST', form);
    addToLibrary(book);
    if (manualIssue?.name === file.name) {
      manualIssue = null;
      renderImportDetails();
    }
    section = book.trashed ? 'trash' : 'all';
    search.value = '';
    renderLibrary();
    if (!retrying) {
      shelf.querySelector('[data-book-id="' + book.id + '"]')?.focus();
      showNotice(added ? 'Book added.' : (book.trashed ? 'Already in Trash.' : 'Already in your library.'));
    }
  } catch (error) {
    const reason = error.name === 'NotReadableError'
      ? 'This file changed or is unavailable. Select it again using Add book.'
      : error.message || 'Could not add this book.';
    manualIssue = { name: file.name, reason, file };
    renderImportDetails();
    if (!retrying) showNotice(file.name + '. ' + reason, true);
  } finally {
    $('add-book').disabled = false;
  }
}

readerTitle.addEventListener('click', () => showContents(contentsPanel.hidden));
contentsList.addEventListener('keydown', event => {
  const rows = [...contentsList.children];
  const current = rows.indexOf(event.target.closest('li'));
  const target = { ArrowDown: current + 1, ArrowUp: current - 1, Home: 0, End: rows.length - 1 }[event.key];
  if (target === undefined) return;
  event.preventDefault();
  rows[Math.min(rows.length - 1, Math.max(0, target))].firstChild.focus();
});
settingsButton.addEventListener('click', () => showTools(settingsPanel.hidden));
function dismissTools(event) {
  if (!settingsPanel.hidden && !settingsPanel.contains(event.target) && !settingsButton.contains(event.target)) showTools(false);
  if (!contentsPanel.hidden && !contentsPanel.contains(event.target) && !readerTitle.contains(event.target)) showContents(false);
}
document.addEventListener('pointerdown', dismissTools);
document.addEventListener('focusin', dismissTools);
$('font-family').addEventListener('change', (event) => {
  const font = event.target.value;
  updateSettings({ fontName: font, fontFamily: ['Georgia', 'Cambria', 'Times New Roman'].includes(font) ? 'serif' : 'sans' });
});
$('page-orientation').addEventListener('change', event => updateSettings({ orientation: event.target.value }));
$('smaller-type').addEventListener('click', () => updateSettings({ fontSize: Math.max(14, settings.fontSize - 2) }));
$('larger-type').addEventListener('click', () => updateSettings({ fontSize: Math.min(40, settings.fontSize + 2) }));
$('back-to-library').addEventListener('click', closeBook);
$('previous-page').addEventListener('click', () => goToPage(reader.pageIndex - 1));
$('next-page').addEventListener('click', () => {
  if (reader.pageIndex < reader.layout.pageCount - 1) goToPage(reader.pageIndex + 1);
  else {
    reader.finished = true;
    closeBook();
  }
});

pageNumber.addEventListener('focus', () => pageNumber.select());
pageNumber.addEventListener('blur', event => {
  if (!reader) return;
  const navigating = event.relatedTarget === $('previous-page') || event.relatedTarget === $('next-page');
  if (!navigating && /^\d+$/.test(pageNumber.value)) goToPage(Number(pageNumber.value) - 1);
  pageNumber.value = reader.pageIndex + 1;
});
pageNumber.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') pageNumber.value = reader.pageIndex + 1;
  if (event.key === 'Enter' || event.key === 'Escape') {
    event.preventDefault();
    readingArea.focus();
  }
});

document.addEventListener('keydown', (event) => {
  if (!reader || event.ctrlKey || event.metaKey || event.altKey || event.defaultPrevented) return;
  if (event.key === 'F11') {
    event.preventDefault();
    if (!event.repeat) toggleFullscreen();
    return;
  }
  if (!contentsPanel.hidden) {
    if (event.key === 'Escape') {
      event.preventDefault();
      showContents(false);
      readerTitle.focus();
    }
    return;
  }
  if (!settingsPanel.hidden && event.key === 'Escape') {
    showTools(false);
    settingsButton.focus();
    return;
  }
  if (event.key === 'Escape' && document.fullscreenElement === readerView && event.target !== pageNumber) {
    event.preventDefault();
    toggleFullscreen();
    return;
  }
  if (event.target.matches('input, select') || settingsPanel.contains(event.target)) return;
  if (['ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown'].includes(event.key)) {
    event.preventDefault();
    const previous = event.key === 'ArrowLeft' || event.key === 'PageUp';
    goToPage(reader.pageIndex + (previous ? -1 : 1));
  }
});

window.addEventListener('pagehide', () => { if (reader) saveProgress(reader); });

// Let the desktop window finish pending writes before closing its local server.
window.chrome?.webview?.addEventListener('message', async event => {
  if (event.data !== 'closing') return;
  await Promise.all([settingsWrite, reader && saveProgress(reader)]);
  window.chrome.webview.postMessage('saved');
});

try {
  const library = await request('/api/library');
  settings = library.settings;
  dismissedIssues = loadDismissedIssues();
  const font = settings.fontName ?? preference('font');
  if ([...$('font-family').options].some(option => option.value === font)) $('font-family').value = font;
  applySettings();
  folderScan = scanBookFolder(library).finally(() => { folderScan = null; });
  window.addEventListener('focus', importBookFolder);
  document.addEventListener('visibilitychange', importBookFolder);
  window.setInterval(importBookFolder, 5000);
} catch (error) {
  $('empty-state').hidden = false;
  $('empty-state').textContent = error.message || 'Could not open your library.';
}
