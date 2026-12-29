// The settings the Folio server stores are exactly the keys the desktop's
// backup already keeps: localStorage entries under `folio.*`, minus the
// transient `folio.hint.*` and `folio.test.*` ones — the same filter as
// src/engine/backup.js. Every value is a string; the server rejects anything
// else (PUT /api/settings).

export const SETTINGS_PREFIX = 'folio.';
export const NOT_KEPT = /^folio\.(hint\.|test)/;

/** A subset of the Web Storage interface, so tests can pass a plain fake. */
export interface StorageLike {
  readonly length: number;
  key(index: number): string | null;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export function isSettingKey(key: string): boolean {
  return key.startsWith(SETTINGS_PREFIX) && !NOT_KEPT.test(key);
}

/** Read the local settings to sync, as a flat string map. */
export function collectSettings(storage: StorageLike): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < storage.length; i++) {
    const k = storage.key(i);
    if (k && isSettingKey(k)) {
      const v = storage.getItem(k);
      if (v !== null) out[k] = v;
    }
  }
  return out;
}

/** Write server settings into local storage, replacing only the synced keys. */
export function applySettings(storage: StorageLike, settings: Record<string, string>): void {
  // Drop local synced keys the server no longer has (whole-document replace).
  for (let i = storage.length - 1; i >= 0; i--) {
    const k = storage.key(i);
    if (k && isSettingKey(k) && !(k in settings)) storage.removeItem(k);
  }
  for (const [k, v] of Object.entries(settings)) {
    if (isSettingKey(k)) storage.setItem(k, v);
  }
}

/** The direction of a sync: pull the server's settings, or push the local ones. */
export type SyncDecision = { direction: 'pull' | 'push'; settings: Record<string, string> };

/**
 * Order-insensitive equality for two flat string maps. The server serialises
 * settings in sorted-key order while `collectSettings()` follows
 * `localStorage.key(i)` enumeration order, so comparing the two with
 * `JSON.stringify` would report a spurious difference for identical settings
 * and re-trigger a pull-and-reload loop (DO-774).
 */
export function settingsEqual(a: Record<string, string>, b: Record<string, string>): boolean {
  const ak = Object.keys(a);
  if (ak.length !== Object.keys(b).length) return false;
  for (const k of ak) {
    if (!Object.prototype.hasOwnProperty.call(b, k) || a[k] !== b[k]) return false;
  }
  return true;
}

/**
 * A non-empty server document is the source of truth (pull); an empty server
 * receives the local settings (push), the first upload. Matches the server's
 * whole-document contract: the client holds the entire settings map.
 */
export function syncDecision(
  local: Record<string, string>,
  server: Record<string, string>,
): SyncDecision {
  return Object.keys(server).length > 0
    ? { direction: 'pull', settings: server }
    : { direction: 'push', settings: local };
}
