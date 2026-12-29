// Pure helpers for the books sync UI (DO-788). The server bounds title/author
// to 2000 characters after trimming (server/internal/api/books.go: metaField);
// these helpers mirror that rule client-side so the UI can reject over-long
// metadata before a request leaves, and format sizes for display.

export const MAX_META_LEN = 2000;

/** Trim a title/author the way the server will (leading/trailing whitespace off). */
export function trimMeta(value: string): string {
  return value.trim();
}

/**
 * The error message for a title/author value, or null when it is acceptable.
 * Mirrors the server's single bound: at most {@link MAX_META_LEN} characters
 * after trimming. An empty string is allowed (it clears the field).
 */
export function bookMetaError(value: string): string | null {
  if (value.trim().length > MAX_META_LEN) {
    return `Must be at most ${MAX_META_LEN} characters`;
  }
  return null;
}

/** A compact human-readable size, e.g. 12.3 MB, for the book list. */
export function formatBytes(size: number): string {
  if (!Number.isFinite(size) || size < 0) return '0 B';
  if (size < 1024) return `${size} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = size;
  let unit = -1;
  do {
    value /= 1024;
    unit += 1;
  } while (value >= 1024 && unit < units.length - 1);
  return `${value.toFixed(value >= 100 ? 0 : 1)} ${units[unit]}`;
}

/** The name to save a downloaded book under, falling back to a neutral one. */
export function downloadFilename(book: { filename?: string }): string {
  const name = (book.filename || '').trim();
  return name || 'book';
}
