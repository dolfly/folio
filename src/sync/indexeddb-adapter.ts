// The production SyncAdapter (DO-888): reads and writes Folio's on-device
// library through `store.js` (`folio-library`) and `textstore.js`
// (`folio-text`). Everything here is IndexedDB-local; the engine decides when
// a network request may happen (behind `canSync` in main.ts), so this adapter
// never talks to the network itself.
//
// State mapping (see docs/cloud-sync.md):
//   settings      ← book.look / cut / from / turned
//   readingState  ← book.spread / openedAt / bookmarks / flagNames
//   annotations   ← marks store (Map<page, strokes>)
//
// Assets map onto the files/covers/text stores:
//   original       imported PDF → files.blob; made-here → files.src (TXT/EPUB)
//   converted_pdf  files.blob when the book was made here (typeset PDF)
//   typeset_map    files.map
//   cover          covers[id];  own_cover → covers["<id>|own"]
//   full_text      textstore.getText(id) (per-page strings)

import type { BookManifest } from '@/api/book-sync';
import { fingerprintBlob } from './fingerprint';
import type { SyncAdapter } from './engine';
import { serverTimeMs, type LocalBookManifest } from './manifest';
import type { Bookmark, LocalBookState, MergedBookState } from './merge';
import * as store from '@/engine/store.js';
import * as textstore from '@/engine/textstore.js';

/** The subset of the `books` store record the adapter reads and writes. */
export interface LocalBook {
  id: string;
  title?: string;
  author?: string;
  pages?: number;
  aspect?: number;
  size?: number;
  fileName?: string;
  addedAt?: number;
  openedAt?: number;
  spread?: number;
  from?: number;
  cut?: number;
  turned?: boolean;
  bookmarks?: number[];
  flagNames?: Record<string, string>;
  look?: Record<string, unknown>;
  source?: string;
  fingerprint?: string;
  /** Server `updatedAt` (epoch ms) the last time this book settled a sync. */
  syncedAt?: number;
  gone?: number;
}

/** The files-store record shape (`getMade`/`putFile`). */
interface MadeFile {
  id: string;
  blob?: Blob;
  src?: Blob;
  srcName?: string;
  map?: unknown;
}

const PDF_MAGIC = new Uint8Array([0x25, 0x50, 0x44, 0x46]); // "%PDF"

/** The manifest source tag: the made-from extension, else "pdf". */
export function sourceOf(book: LocalBook, made: MadeFile | null): string {
  if (made?.srcName) {
    const m = made.srcName.match(/\.(\w+)$/);
    if (m) return m[1].toLowerCase();
  }
  return book.source ?? 'pdf';
}

/** A stable "last local change" time, used to diff against the server manifest. */
export function activityTime(book: LocalBook): number {
  return Math.max(book.openedAt ?? 0, book.addedAt ?? 0, book.syncedAt ?? 0);
}

/** Folio bookmarks are bare page numbers; the sync document carries {id, updatedAt}. */
export function bookmarksToRemote(pages: number[] | undefined, at: number): Bookmark[] {
  return (pages ?? []).map((page) => ({ id: String(page), page, updatedAt: at }));
}

export function remoteToPages(bookmarks: Bookmark[] | undefined): number[] {
  return (bookmarks ?? [])
    .map((b) => (typeof b.page === 'number' ? b.page : Number.parseInt(String(b.id), 10)))
    .filter((n) => Number.isInteger(n))
    .sort((a, b) => a - b);
}

/** Ink marks (Map<page, strokes>) → the annotations JSON document. */
export function marksToAnnotations(marks: Map<number, unknown[]>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [page, strokes] of marks) if (strokes.length) out[String(page)] = strokes;
  return { marks: out };
}

/** The annotations JSON document → ink marks, for writing back after a pull. */
export function annotationsToMarks(annotations: Record<string, unknown>): Map<number, unknown[]> {
  const out = new Map<number, unknown[]>();
  const marks = annotations.marks;
  if (marks && typeof marks === 'object') {
    for (const [page, strokes] of Object.entries(marks as Record<string, unknown>)) {
      const n = Number.parseInt(page, 10);
      if (Number.isInteger(n) && Array.isArray(strokes)) out.set(n, strokes as unknown[]);
    }
  }
  return out;
}

/** A book record + its marks → the three state documents and their LWW times. */
export function bookToState(book: LocalBook, marks: Map<number, unknown[]>): LocalBookState {
  const at = book.openedAt ?? book.addedAt ?? 0;
  return {
    settings: {
      look: book.look ?? {},
      cut: book.cut,
      from: book.from,
      turned: book.turned,
    },
    readingState: {
      spread: book.spread,
      openedAt: book.openedAt,
      bookmarks: bookmarksToRemote(book.bookmarks, at),
      flagNames: book.flagNames ?? {},
    },
    annotations: marksToAnnotations(marks),
    settingsAt: at,
    readingAt: book.openedAt ?? 0,
  };
}

/** Apply a merged state triple back onto a book record (settings/reading/bookmarks). */
export function applyState(book: LocalBook, state: MergedBookState): LocalBook {
  const next: LocalBook = { ...book };
  const s = (state.settings ?? {}) as Record<string, unknown>;
  if (s.look && typeof s.look === 'object') next.look = { ...(book.look ?? {}), ...(s.look as Record<string, unknown>) };
  if (typeof s.cut === 'number') next.cut = s.cut;
  if (typeof s.from === 'number') next.from = s.from;
  if (typeof s.turned === 'boolean') next.turned = s.turned;
  const r = (state.readingState ?? {}) as Record<string, unknown>;
  if (typeof r.spread === 'number') next.spread = r.spread;
  if (typeof r.openedAt === 'number') next.openedAt = r.openedAt;
  next.bookmarks = remoteToPages(r.bookmarks as Bookmark[] | undefined);
  if (r.flagNames && typeof r.flagNames === 'object') next.flagNames = { ...(r.flagNames as Record<string, string>) };
  return next;
}

/** Serialize a typeset map (typed arrays) as JSON, the same way backup.js does. */
export function writeTypesetMap(map: unknown): string {
  return JSON.stringify(map, (_k, v) => (ArrayBuffer.isView(v) ? Array.from(v as unknown as ArrayLike<number>) : v));
}

/** Read a typeset map back from JSON, restoring the typed arrays. */
export function readTypesetMap(json: string): unknown {
  const map = JSON.parse(json) as { places?: Record<string, number>; lines?: Record<string, number>[]; [k: string]: unknown };
  const floats = (v: Record<string, number>): Float32Array => Float32Array.from(Object.values(v));
  return {
    ...map,
    places: map.places ? floats(map.places) : map.places,
    lines: Array.isArray(map.lines) ? map.lines.map((l) => floats(l)) : map.lines,
  };
}

async function isPdfBlob(blob: Blob): Promise<boolean> {
  const head = new Uint8Array(await blob.slice(0, 4).arrayBuffer());
  return head[0] === PDF_MAGIC[0] && head[1] === PDF_MAGIC[1] && head[2] === PDF_MAGIC[2] && head[3] === PDF_MAGIC[3];
}

function mimeOfSource(srcName?: string): string {
  const ext = (srcName?.match(/\.(\w+)$/)?.[1] ?? '').toLowerCase();
  if (ext === 'epub') return 'application/epub+zip';
  if (ext === 'txt' || ext === 'md') return 'text/plain';
  return 'application/pdf';
}

/** Decode a raster cover blob's pixel dimensions, for a pulled book's page aspect. */
async function blobDimensions(blob: Blob): Promise<{ width: number; height: number } | null> {
  try {
    if (typeof createImageBitmap === 'function') {
      const bmp = await createImageBitmap(blob);
      const dims = { width: bmp.width, height: bmp.height };
      bmp.close();
      return dims.width > 0 && dims.height > 0 ? dims : null;
    }
    const url = URL.createObjectURL(blob);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const i = new Image();
        i.onload = () => resolve(i);
        i.onerror = () => reject(new Error('image decode failed'));
        i.src = url;
      });
      return img.naturalWidth > 0 && img.naturalHeight > 0 ? { width: img.naturalWidth, height: img.naturalHeight } : null;
    } finally {
      URL.revokeObjectURL(url);
    }
  } catch {
    return null;
  }
}

/** A pulled book's page count: the full text's length, else the PDF's own count. */
async function derivePageCount(id: string): Promise<number | undefined> {
  const full = await textstore.getText(id);
  if (full && full.length) return full.length;
  const made = (await store.getMade(id)) as MadeFile | undefined;
  if (!made?.blob) return undefined;
  try {
    const { openPdf } = await import('../engine/pdfdoc');
    const doc = await openPdf(await made.blob.arrayBuffer());
    try {
      return doc.numPages;
    } finally {
      if (doc && typeof doc.destroy === 'function') doc.destroy();
    }
  } catch {
    return undefined;
  }
}

/** A pulled book's page aspect, from its rendered cover (always 1024px wide). */
async function deriveAspect(id: string): Promise<number | undefined> {
  const cover = await store.getCover(id);
  if (!cover) return undefined;
  const dims = await blobDimensions(cover);
  return dims ? dims.width / dims.height : undefined;
}

/**
 * Build the production adapter. A book pulled onto a fresh device has no book
 * record when `writeState`/`writeAsset` run (the engine writes state first,
 * assets, then the manifest), so the per-book state is buffered here and
 * flushed by `writeBook`.
 */
export function createIndexedDbSyncAdapter(): SyncAdapter {
  const pendingState = new Map<string, MergedBookState>();

  async function toManifest(book: LocalBook): Promise<LocalBookManifest> {
    const made = (await store.getMade(book.id)) as MadeFile | undefined;
    const blob = made?.blob;
    let fingerprint = book.fingerprint;
    if (!fingerprint && blob) {
      fingerprint = await fingerprintBlob(blob);
      await store.suppressLibraryChange(() => store.putBook({ ...book, fingerprint }));
    }
    return {
      clientBookId: book.id,
      fingerprint: fingerprint ?? '',
      title: book.title ?? '',
      author: book.author ?? '',
      filename: book.fileName ?? '',
      mimeType: made?.src ? mimeOfSource(made.srcName) : 'application/pdf',
      sizeBytes: blob?.size ?? book.size ?? 0,
      source: sourceOf(book, made ?? null),
      deleted: false,
      updatedAt: activityTime(book),
    };
  }

  return {
    async listLocalBooks() {
      const [active, gone] = await Promise.all([store.listBooks(), store.goneBooks()] as const);
      const manifests = await Promise.all((active as LocalBook[]).map(toManifest));
      for (const g of gone as LocalBook[]) {
        manifests.push({
          clientBookId: g.id,
          fingerprint: '',
          title: '',
          author: '',
          filename: '',
          mimeType: '',
          sizeBytes: 0,
          source: '',
          deleted: true,
          updatedAt: 0,
        });
      }
      return manifests;
    },

    async listLocalAssetKinds(id) {
      const made = (await store.getMade(id)) as MadeFile | undefined;
      const kinds: string[] = [];
      if (made?.blob) kinds.push(made.src ? 'converted_pdf' : 'original');
      if (made?.src) kinds.push('original');
      if (made?.map) kinds.push('typeset_map');
      if (await store.getCover(id)) kinds.push('cover');
      if (await store.getOwnCover(id)) kinds.push('own_cover');
      if (await textstore.getText(id)) kinds.push('full_text');
      return kinds;
    },

    async readAsset(id, kind) {
      const made = (await store.getMade(id)) as MadeFile | undefined;
      switch (kind) {
        case 'original':
          return made?.src ?? made?.blob ?? null;
        case 'converted_pdf':
          return made?.src ? made.blob ?? null : null;
        case 'typeset_map':
          return made?.map ? new Blob([writeTypesetMap(made.map)], { type: 'application/json' }) : null;
        case 'cover':
          return store.getCover(id);
        case 'own_cover':
          return store.getOwnCover(id);
        case 'full_text': {
          const pages = await textstore.getText(id);
          return pages ? new Blob([JSON.stringify(pages)], { type: 'application/json' }) : null;
        }
        default:
          return null;
      }
    },

    async writeAsset(id, kind, blob) {
      await store.suppressLibraryChange(async () => {
        switch (kind) {
          case 'converted_pdf': {
            const made = ((await store.getMade(id)) as MadeFile | undefined) ?? { id };
            await store.putFile({ ...made, id, blob });
            break;
          }
          case 'original': {
            const made = ((await store.getMade(id)) as MadeFile | undefined) ?? { id };
            if (await isPdfBlob(blob)) await store.putFile({ ...made, id, blob });
            else await store.putFile({ ...made, id, src: blob, srcName: made.srcName ?? 'source.txt' });
            break;
          }
          case 'typeset_map': {
            const made = ((await store.getMade(id)) as MadeFile | undefined) ?? { id };
            await store.putFile({ ...made, id, map: readTypesetMap(await blob.text()) });
            break;
          }
          case 'cover':
            await store.putCover(id, blob);
            break;
          case 'own_cover':
            await store.putOwnCover(id, blob);
            break;
          case 'full_text':
            await textstore.putText(id, JSON.parse(await blob.text()));
            break;
        }
      });
    },

    async readLocalState(id) {
      const book = (await store.getBook(id)) as LocalBook | undefined;
      if (!book) return { settings: {}, readingState: {}, annotations: {}, settingsAt: 0, readingAt: 0 };
      return bookToState(book, (await store.getMarks(id)) as Map<number, unknown[]>);
    },

    async writeBook(manifest: BookManifest) {
      const book = (await store.getBook(manifest.clientBookId)) as LocalBook | undefined;
      const pending = pendingState.get(manifest.clientBookId);
      pendingState.delete(manifest.clientBookId);
      const base = pending ? applyState(book ?? { id: manifest.clientBookId }, pending) : (book ?? { id: manifest.clientBookId });
      const next: LocalBook = {
        ...base,
        id: manifest.clientBookId,
        title: manifest.title || base.title || '',
        author: manifest.author || base.author || '',
        fileName: manifest.filename || base.fileName || '',
        ...(manifest.sizeBytes > 0 ? { size: manifest.sizeBytes } : {}),
        fingerprint: manifest.fingerprint || base.fingerprint || '',
        syncedAt: serverTimeMs(manifest.updatedAt) || Date.now(),
      };
      if (!book) next.addedAt = next.addedAt ?? Date.now();
      // The manifest carries no page count/aspect, and a pulled book has no
      // local record of them yet: derive from the assets already written
      // (full_text length, cover dimensions, the PDF itself) so the shelf can
      // build its model and the book opens (DO-886 B2). Reads happen outside
      // the suppression window so a concurrent user edit still notifies.
      if (!next.pages) next.pages = await derivePageCount(manifest.clientBookId);
      if (!next.aspect) next.aspect = (await deriveAspect(manifest.clientBookId)) ?? 0.7;
      await store.suppressLibraryChange(() => store.putBook(next));
    },

    async writeState(id, state) {
      await store.suppressLibraryChange(async () => {
        const marks = annotationsToMarks(state.annotations);
        for (const [page, strokes] of marks) await store.putMarks(id, page, strokes);
        const book = (await store.getBook(id)) as LocalBook | undefined;
        if (book) await store.putBook(applyState(book, state));
        else pendingState.set(id, state);
      });
    },

    async removeBook(id) {
      pendingState.delete(id);
      await store.suppressLibraryChange(() => store.deleteBook(id));
    },
  };
}
