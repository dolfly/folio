import { ref } from 'vue';
import { defineStore } from 'pinia';
import type { StorageLike } from '@/api/settings';

/**
 * The "cloud sync enabled" switch (DO-887).
 *
 * It lives under an independent local key — deliberately NOT `folio.*` — so the
 * settings sync (which sweeps every `folio.*` key) never uploads it. If it were
 * a synced key, the switch would be pushed to the server and pulled back again,
 * forming a sync loop with itself.
 */
const CLOUD_SYNC_KEY = 'cloudSync.enabled';
const ENABLED_VALUE = '1';

let storage: StorageLike | null = null;

function getStorage(): StorageLike {
  if (!storage) {
    if (typeof localStorage === 'undefined') throw new Error('localStorage is not available');
    storage = localStorage;
  }
  return storage;
}

/** Test seam: swap the storage the store reads and writes. */
export function __setCloudSyncDepsForTesting(s: StorageLike) {
  storage = s;
}

/**
 * The one place the "may we talk to the network" policy is decided: a sync is
 * allowed only when the switch is on AND a session exists. `main.ts` uses this
 * for both the cold-start sync and the debounced settings push, so a fresh
 * install (switch off) makes no account/settings/books request at all.
 */
export function canSync(enabled: boolean, loggedIn: boolean): boolean {
  return enabled && loggedIn;
}

export const useCloudSyncStore = defineStore('cloudSync', () => {
  const enabled = ref(false);

  /** Read the persisted switch on startup; default off, never touches the network. */
  function restore() {
    try {
      enabled.value = getStorage().getItem(CLOUD_SYNC_KEY) === ENABLED_VALUE;
    } catch {
      enabled.value = false;
    }
  }

  /** Flip the switch and persist it. Persistence is best-effort; the in-memory state wins. */
  function setEnabled(value: boolean) {
    enabled.value = value;
    try {
      if (value) getStorage().setItem(CLOUD_SYNC_KEY, ENABLED_VALUE);
      else getStorage().removeItem(CLOUD_SYNC_KEY);
    } catch {
      /* ignore: an unavailable localStorage just means the switch won't survive a reload */
    }
  }

  return { enabled, restore, setEnabled };
});
