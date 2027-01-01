/**
 * Type declarations for the migrated 3D engine (src/engine/main.js).
 *
 * The engine itself stays in plain JavaScript (it is a faithful, module-by-module
 * migration of Folio's original vanilla ES modules). The Vue shell consumes only the
 * narrow surface declared here; everything else is an implementation detail.
 */

/** One page's words with their places, as returned by `BookText.words(page)`. */
export interface PageWords {
  str: string;
  xs: number[];
  xe: number[];
  ys: number[];
  ye: number[];
  lines: Array<{ a: number; b: number; left: boolean; down: boolean; x0: number; x1: number; y0: number; y1: number }>;
}

/** A rectangle over one line of a page, as returned by `boxes()`. */
export interface WashBox {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  a: number;
  b: number;
}

export interface ReaderText {
  /** A page's words with their places, or null until they have been fetched.
   * With `then`, it is invoked with the page once the async fetch lands. */
  words(page: number, then?: (page: PageWords) => void): PageWords | null;
}

export interface ReaderInk {
  /** Highlight (or clear, with null) a wash over one page. */
  setOver(over: { page: number; wash: WashBox[] } | null): void;
}

export interface FolioReader {
  isOpen: boolean;
  /** True when only a single page is shown (zoom/narrow), so there is no spread. */
  solo: boolean;
  /** Reader lifecycle: null (idle) | 'opening' | 'reading' | 'closing'. */
  phase?: string | null;
  meta?: { id?: string; title?: string; author?: string; rtl?: boolean; pages?: number } | null;
  entry?: { meta?: { id?: string; title?: string } } | null;
  text?: ReaderText | null;
  ink?: ReaderInk | null;
  /** The 1-based page currently under the pointer / at the read position. */
  pageHere(): number;
  /** The pages of the current spread: `{ left, right }`, either may be null. */
  spreadPages(): { left: number | null; right: number | null };
  /** Turn to the next spread; false when there is none. */
  next(): boolean;
  /** Turn to the previous spread; false when there is none. */
  prev(): boolean;
  /** Leaves currently in flight (a page turn in progress); empty when settled. */
  flights: unknown[];
  /** A multi-leaf block jump in progress, if any. */
  fan: unknown | null;
  /** Close the open book and return to the shelf (no-op if none is open). */
  close(): void;
}

export interface FolioApp {
  /** Open a book by its library id, optionally at a 1-based page. No-op if the id is unknown. */
  openBookById(id: string, page?: number): void;
  /** Select a book on the shelf (turn it face-out) without opening it. */
  selectBook(id: string): void;
  /** The reader, used to read the currently open book's metadata. */
  reader: FolioReader;
  /** The shelf, used to read the selected book's metadata. */
  shelf: { entries: Array<{ meta?: { id?: string; title?: string } }>; selected: number };
  /**
   * Hook the Vue shell sets to be told when the side panel opens (its mode) or
   * closes (`null`). Used to mount/unmount the cloud-sync section the engine
   * renders as a placeholder inside Settings (DO-887).
   */
  onPanelModeChange?: (mode: string | null) => void;
  /**
   * Hook the Vue shell sets to be told when a book file is added to the local
   * library (with the original `File`). The shell auto-uploads it to the cloud
   * bookshelf when the user is signed in and cloud sync is on (DO-886 R4).
   */
  onBookAdded?: (meta: { id?: string; title?: string; author?: string }, file: File) => void;
  /** Close any open popover (the add-book menu, arrange, light, goto). */
  closePopovers(): void;
}

/** Build and start the WebGL bookshelf/reader, and wire the DOM. Resolves once the library is loaded. */
export function boot(): Promise<FolioApp>;
