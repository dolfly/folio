/**
 * Type declarations for the migrated 3D engine (src/engine/main.js).
 *
 * The engine itself stays in plain JavaScript (it is a faithful, module-by-module
 * migration of Folio's original vanilla ES modules). The Vue shell consumes only the
 * narrow surface declared here; everything else is an implementation detail.
 */
export interface FolioReader {
  isOpen: boolean;
  meta?: { id?: string; title?: string; author?: string } | null;
  entry?: { meta?: { id?: string; title?: string } } | null;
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
}

/** Build and start the WebGL bookshelf/reader, and wire the DOM. Resolves once the library is loaded. */
export function boot(): Promise<FolioApp>;
