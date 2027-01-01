// IndexedDB persistence. Everything stays on the device: PDF bytes, covers, reading position, annotations.
//
// stores
//   books  { id, title, author, pages, aspect, size, fileName, addedAt, openedAt, spread (leaves on the left), from, cut (leaves.js), bookmarks[], look{}, outline?,
//            shelf?, shelfName? (one of your shelves), order? (your own order) }
//   files  { id, blob, src?, srcName?, map? } — the PDF; for a book made here (textbook.js) also the text or EPUB it was made
//            from, and where each line of it went
//   covers { id, blob }                 — JPEG of page 1, rendered once at import; under "<id>|own" a picture you chose yourself
//   marks  { key:"<id>|<page>", bookId, page, strokes[] }

import { drop } from './pagestore.js';
import { drop as dropText } from './textstore.js';

const DB_NAME = 'folio-library';
const DB_VERSION = 1;
let dbp = null;

function open() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('books')) db.createObjectStore('books', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('files')) db.createObjectStore('files', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('covers')) db.createObjectStore('covers', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('marks')) {
        const s = db.createObjectStore('marks', { keyPath: 'key' });
        s.createIndex('bookId', 'bookId', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      // a newer version of the database (from a newer Folio) still opens, at its own version
      if (req.error && req.error.name === 'VersionError') {
        const again = indexedDB.open(DB_NAME);
        again.onsuccess = () => resolve(again.result);
        again.onerror = () => reject(again.error);
      } else reject(req.error);
    };
  });
  return dbp;
}

function tx(storeNames, mode, fn) {
  return open().then(
    (db) =>
      new Promise((resolve, reject) => {
        const t = db.transaction(storeNames, mode);
        let result;
        Promise.resolve(fn(t)).then((r) => (result = r));
        t.oncomplete = () => resolve(result);
        t.onerror = () => reject(t.error);
        t.onabort = () => reject(t.error || new Error('transaction aborted'));
      }),
  );
}

const reqP = (req) =>
  new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

// Library change notification. The sync wiring (src/main.ts) subscribes so a
// book added / edited / read in-session schedules a sync without a reload. The
// sync adapter runs its pull write-back inside suppressLibraryChange so that
// pulling remote books never re-triggers a sync (no push/pull loop).
const changeWatchers = new Set();
export function onLibraryChange(fn) {
  changeWatchers.add(fn);
  return () => changeWatchers.delete(fn);
}
let changeSuppress = 0;
export function suppressLibraryChange(fn) {
  changeSuppress++;
  const result = fn();
  if (result && typeof result.then === 'function') {
    return Promise.resolve(result).finally(() => {
      changeSuppress--;
    });
  }
  changeSuppress--;
  return result;
}
export function notifyLibraryChange() {
  if (changeSuppress) return;
  for (const fn of changeWatchers) {
    try {
      fn();
    } catch {}
  }
}

export async function persist() {
  try {
    if (navigator.storage && navigator.storage.persist) return await navigator.storage.persist();
  } catch {}
  return false;
}

const allBooks = () => tx(['books'], 'readonly', (t) => reqP(t.objectStore('books').getAll()));

export const listBooks = () => allBooks().then((all) => all.filter((m) => !m.gone));

/** Books that were removed (meta.gone: when), and are kept for as long as that can be taken back. */
export const goneBooks = () => allBooks().then((all) => all.filter((m) => m.gone));

// (`commit`: written even if the app is closed the next moment)
const commit = (t) => t.commit && t.commit();

export function putBook(book) {
  if (book.lent) return Promise.resolve(); // (the lexicon stands on no shelf)
  return tx(['books'], 'readwrite', (t) => {
    t.objectStore('books').put(book);
    commit(t);
  }).then(notifyLibraryChange);
}

/** Save several books in one transaction. */
export function putBooks(books) {
  if (!books.length) return Promise.resolve();
  return tx(['books'], 'readwrite', (t) => {
    const s = t.objectStore('books');
    for (const b of books) s.put(b);
  }).then(notifyLibraryChange);
}

/** made: { src, srcName, map }, for a book made here. */
export async function addBook(book, fileBlob, coverBlob, made = null) {
  const add = () =>
    tx(['books', 'files', 'covers'], 'readwrite', (t) => {
      t.objectStore('books').put(book);
      t.objectStore('files').put({ id: book.id, blob: fileBlob, ...(made || {}) });
      if (coverBlob) t.objectStore('covers').put({ id: book.id, blob: coverBlob });
    });
  try {
    const added = await add();
    notifyLibraryChange();
    return added;
  } catch (err) {
    // no room left: what lies in the bin makes some
    const gone = err && err.name === 'QuotaExceededError' ? await goneBooks() : [];
    if (!gone.length) throw err;
    for (const m of gone) await deleteBook(m.id);
    const added = await add();
    notifyLibraryChange();
    return added;
  }
}

export function getFile(id) {
  return tx(['files'], 'readonly', (t) => reqP(t.objectStore('files').get(id))).then((r) => r && r.blob);
}

/** A file that is no book of the shelf's (a dictionary's). */
export function putDictFile(id, blob) {
  return tx(['files'], 'readwrite', (t) => void t.objectStore('files').put({ id, blob }));
}

/** The names of the files that begin so (the dictionaries'). */
export function fileKeys(prefix) {
  return tx(['files'], 'readonly', (t) => reqP(t.objectStore('files').getAllKeys(IDBKeyRange.bound(prefix, prefix + '\uffff'))));
}
export function dropFiles(prefix) {
  return tx(['files'], 'readwrite', (t) => void t.objectStore('files').delete(IDBKeyRange.bound(prefix, prefix + '\uffff')));
}

/** One book's record, or undefined. */
export function getBook(id) {
  return tx(['books'], 'readonly', (t) => reqP(t.objectStore('books').get(id)));
}

/** … with what it was made from, if it was made here. */
export function getMade(id) {
  return tx(['files'], 'readonly', (t) => reqP(t.objectStore('files').get(id)));
}

/** The same book, set anew: its PDF, its places and all its marks (Map(page → strokes), or null: as they are) at once. */
export async function resetBook(book, fileBlob, made, marks = null, coverBlob = null) {
  drop(book.id);
  dropText(book.id);
  const keys = marks
    ? await tx(['marks'], 'readonly', (t) => reqP(t.objectStore('marks').index('bookId').getAllKeys(IDBKeyRange.only(book.id))))
    : [];
  return tx(['books', 'files', 'covers', 'marks'], 'readwrite', (t) => {
    t.objectStore('books').put(book);
    t.objectStore('files').put({ id: book.id, blob: fileBlob, ...made });
    if (coverBlob) t.objectStore('covers').put({ id: book.id, blob: coverBlob });
    const m = t.objectStore('marks');
    for (const k of keys) m.delete(k);
    if (marks) for (const [page, strokes] of marks) if (strokes.length) m.put({ key: `${book.id}|${page}`, bookId: book.id, page, strokes });
    commit(t);
  }).then(notifyLibraryChange);
}

/** The same PDF, read from its other end: its places, and its marks for the pages as they are called now. */
export async function turnBook(book, marks) {
  drop(book.id);
  dropText(book.id);
  const keys = await tx(['marks'], 'readonly', (t) => reqP(t.objectStore('marks').index('bookId').getAllKeys(IDBKeyRange.only(book.id))));
  return tx(['books', 'marks'], 'readwrite', (t) => {
    t.objectStore('books').put(book);
    const m = t.objectStore('marks');
    for (const k of keys) m.delete(k);
    for (const [page, strokes] of marks) if (strokes.length) m.put({ key: `${book.id}|${page}`, bookId: book.id, page, strokes });
    commit(t);
  }).then(notifyLibraryChange);
}

export function getCover(id) {
  return tx(['covers'], 'readonly', (t) => reqP(t.objectStore('covers').get(id))).then((r) => r && r.blob);
}

/** The cover rendered at import (not the user's own). */
export function putCover(id, blob) {
  return tx(['covers'], 'readwrite', (t) => {
    t.objectStore('covers').put({ id, blob });
    commit(t);
  }).then(notifyLibraryChange);
}

/** Upsert the files record for a book (its PDF, source, or typeset map). */
export function putFile(file, blob) {
  // (a dictionary's: id + blob, and nothing to tell the library-sync about)
  if (blob !== undefined) return putDictFile(file, blob);
  return tx(['files'], 'readwrite', (t) => {
    t.objectStore('files').put(file);
    commit(t);
  }).then(notifyLibraryChange);
}

/** The picture you put on a book yourself. */
export const getOwnCover = (id) => getCover(`${id}|own`);
export function putOwnCover(id, blob) {
  return tx(['covers'], 'readwrite', (t) => {
    t.objectStore('covers').put({ id: `${id}|own`, blob });
    commit(t);
  }).then(notifyLibraryChange);
}

export async function deleteBook(id) {
  drop(id);
  dropText(id);
  const keys = await tx(['marks'], 'readonly', (t) =>
    reqP(t.objectStore('marks').index('bookId').getAllKeys(IDBKeyRange.only(id))),
  );
  return tx(['books', 'files', 'covers', 'marks'], 'readwrite', (t) => {
    t.objectStore('books').delete(id);
    t.objectStore('files').delete(id);
    t.objectStore('covers').delete(id);
    t.objectStore('covers').delete(`${id}|own`);
    const m = t.objectStore('marks');
    for (const k of keys) m.delete(k);
  }).then(notifyLibraryChange);
}

export async function getMarks(bookId) {
  const rows = await tx(['marks'], 'readonly', (t) =>
    reqP(t.objectStore('marks').index('bookId').getAll(IDBKeyRange.only(bookId))),
  );
  const map = new Map();
  for (const r of rows) if (r.strokes && r.strokes.length) map.set(r.page, r.strokes);
  return map;
}

export function putMarks(bookId, page, strokes) {
  const key = `${bookId}|${page}`;
  return tx(['marks'], 'readwrite', (t) => {
    const s = t.objectStore('marks');
    if (!strokes || !strokes.length) s.delete(key);
    else s.put({ key, bookId, page, strokes });
    commit(t);
  }).then(notifyLibraryChange);
}

/** How many pages of each book carry marks: Map(bookId → count). Keys only, so it stays cheap. */
export async function countMarks() {
  const keys = await tx(['marks'], 'readonly', (t) => reqP(t.objectStore('marks').getAllKeys()));
  const out = new Map();
  for (const k of keys) {
    const id = String(k).split('|')[0];
    out.set(id, (out.get(id) || 0) + 1);
  }
  return out;
}

