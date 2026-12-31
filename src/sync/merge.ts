// Conflict-merge rules for per-book data (DO-888). These are pure so they can
// be unit-tested without storage or network, and they implement the rules the
// design doc commits to:
//
// - book settings: last-write-wins on the whole document;
// - reading position: last-write-wins on the whole document;
// - bookmarks: set union by bookmark id, latest `updatedAt` wins a shared id;
// - annotations: set union by mark key (page / stroke id); for a key present on
//   both sides the local value wins (phase-1 simplification — full per-mark
//   timestamps are out of scope and documented in docs/cloud-sync.md).

export interface ReadingState {
  [key: string]: unknown;
}

export interface BookSettings {
  [key: string]: unknown;
}

export interface Bookmark {
  id: string;
  updatedAt: number;
  [key: string]: unknown;
}

export type Annotations = Record<string, unknown>;

export type MergeSource = 'local' | 'remote';

export interface MergeResult<T> {
  value: T;
  source: MergeSource;
}

/** Last-write-wins between two timestamped documents. */
export function mergeLastWrite<T>(local: T, localAt: number, remote: T, remoteAt: number): MergeResult<T> {
  return localAt >= remoteAt ? { value: local, source: 'local' } : { value: remote, source: 'remote' };
}

/** Merge two bookmark lists by id, keeping the newest revision of each id. */
export function mergeBookmarks(local: Bookmark[], remote: Bookmark[]): Bookmark[] {
  const byId = new Map<string, Bookmark>();
  for (const b of remote) byId.set(b.id, b);
  for (const b of local) {
    const existing = byId.get(b.id);
    if (!existing || b.updatedAt >= existing.updatedAt) byId.set(b.id, b);
  }
  return Array.from(byId.values()).sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Merge two annotation documents as a union of mark keys. A key present on both
 * sides keeps the local value (the device pushing the merge wins that key).
 */
export function mergeAnnotations(local: Annotations, remote: Annotations): Annotations {
  return { ...remote, ...local };
}

/**
 * Merge a complete per-book state triple by applying the rules above. Settings
 * and reading state are LWW by their `updatedAt`; bookmarks are unioned within
 * readingState; annotations are key-union.
 */
export interface LocalBookState {
  settings: BookSettings;
  readingState: ReadingState;
  annotations: Annotations;
  settingsAt: number;
  readingAt: number;
}

export interface ServerBookState {
  settings: BookSettings;
  readingState: ReadingState;
  annotations: Annotations;
  updatedAt?: string;
}

export interface MergedBookState {
  settings: BookSettings;
  readingState: ReadingState;
  annotations: Annotations;
}

export function mergeBookState(local: LocalBookState, remote: ServerBookState): MergedBookState {
  const remoteAt = Date.parse(remote.updatedAt ?? '');
  const remoteReadingAt = Number.isFinite(remoteAt) ? remoteAt : 0;
  const remoteSettingsAt = Number.isFinite(remoteAt) ? remoteAt : 0;

  const settings = mergeLastWrite(local.settings, local.settingsAt, remote.settings, remoteSettingsAt);
  const reading = mergeLastWrite(local.readingState, local.readingAt, remote.readingState, remoteReadingAt);

  // Bookmarks are always a union across BOTH devices, independent of which side
  // won the reading-document LWW. Taking them from the LWW winner (reading.value)
  // would drop local-only bookmarks whenever the remote document is newer.
  const localBookmarks = (local.readingState.bookmarks ?? []) as Bookmark[];
  const remoteBookmarks = (remote.readingState.bookmarks ?? []) as Bookmark[];
  const readingValue: ReadingState = {
    ...reading.value,
    bookmarks: mergeBookmarks(localBookmarks, remoteBookmarks),
  };

  return {
    settings: settings.value,
    readingState: readingValue,
    annotations: mergeAnnotations(local.annotations, remote.annotations),
  };
}
