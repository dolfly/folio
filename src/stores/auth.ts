import { defineStore } from 'pinia';
import { ApiError, apiBase, createClient, type Client, type User } from '@/api/client';
import { applySettings, collectSettings, settingsEqual, syncDecision, type StorageLike } from '@/api/settings';

/** localStorage key for the session; deliberately not under `folio.` so the
 * settings sync (which sweeps `folio.*`) never uploads the token. */
const SESSION_KEY = 'auth.session';

interface Session {
  token: string;
  user: User;
}

let client: Client | null = null;
let storage: StorageLike | null = null;

function getClient(): Client {
  if (!client) client = createClient(apiBase());
  return client;
}

function getStorage(): StorageLike {
  if (!storage) {
    if (typeof localStorage === 'undefined') throw new Error('localStorage is not available');
    storage = localStorage;
  }
  return storage;
}

/** Test seam: swap the client and storage the store uses, without network/global state. */
export function __setAuthDepsForTesting(c: Client, s: StorageLike) {
  client = c;
  storage = s;
}

export const useAuthStore = defineStore('auth', {
  state: () => ({
    token: null as string | null,
    user: null as User | null,
    busy: false,
    error: null as string | null,
    lastPushed: null as Record<string, string> | null,
    /** Epoch millis of the last successful pull/push; null when never synced. */
    lastSyncedAt: null as number | null,
  }),

  getters: {
    isLoggedIn: (s) => s.token !== null,
  },

  actions: {
    /** Restore a saved session on startup, without touching the network. */
    restore() {
      try {
        const raw = getStorage().getItem(SESSION_KEY);
        if (!raw) return;
        const s = JSON.parse(raw) as Session;
        if (s && typeof s.token === 'string' && s.user && typeof s.user.username === 'string') {
          this.token = s.token;
          this.user = s.user;
        }
      } catch {
        /* an unreadable session just means a signed-out start */
      }
    },

    _saveSession() {
      const st = getStorage();
      if (this.token && this.user) st.setItem(SESSION_KEY, JSON.stringify({ token: this.token, user: this.user }));
      else st.removeItem(SESSION_KEY);
    },

    async login(username: string, password: string) {
      return this._auth(() => getClient().login(username, password));
    },

    async register(username: string, password: string) {
      return this._auth(() => getClient().register(username, password));
    },

    /** Log in or register, then bring settings in line with the server. */
    async _auth(run: () => Promise<{ token: string; user: User }>) {
      this.busy = true;
      this.error = null;
      try {
        const r = await run();
        this.token = r.token;
        this.user = r.user;
        this._saveSession();
        const result = await this.syncNow();
        if (result === 'pull') {
          // The server's settings replaced the local ones; reload so the engine
          // picks them up (the same way a restored backup applies).
          if (typeof window !== 'undefined') window.location.reload();
        }
      } catch (e) {
        this.error = e instanceof ApiError ? e.message : 'Could not reach the server';
        throw e;
      } finally {
        this.busy = false;
      }
    },

    /** Flush local settings to the server, then sign out. */
    async logout() {
      if (this.token) {
        try {
          await this.pushSettings();
        } catch {
          /* best-effort flush; signing out must still succeed */
        }
      }
      this.token = null;
      this.user = null;
      this.lastPushed = null;
      this.lastSyncedAt = null;
      this._saveSession();
    },

    /**
     * Pull or push, depending on the server's state. Returns `'pull'` when the
     * server's settings replaced the local ones, `'push'` when the local ones
     * were uploaded, `'unchanged'` when the two already matched.
     */
    async syncNow(): Promise<'pull' | 'push' | 'unchanged'> {
      if (!this.token) return 'unchanged';
      const local = collectSettings(getStorage());
      const { settings } = await getClient().getSettings(this.token);
      const d = syncDecision(local, settings);
      let result: 'pull' | 'push' | 'unchanged';
      if (d.direction === 'pull') {
        if (!settingsEqual(local, d.settings)) {
          applySettings(getStorage(), d.settings);
          this.lastPushed = d.settings;
          result = 'pull';
        } else {
          this.lastPushed = d.settings;
          result = 'unchanged';
        }
      } else {
        await getClient().putSettings(this.token, d.settings);
        this.lastPushed = d.settings;
        result = 'push';
      }
      this.lastSyncedAt = Date.now();
      return result;
    },

    /** Upload the local settings, skipping when nothing changed since the last push. */
    async pushSettings() {
      if (!this.token) return;
      const local = collectSettings(getStorage());
      if (this.lastPushed && settingsEqual(local, this.lastPushed)) return;
      const { settings } = await getClient().putSettings(this.token, local);
      this.lastPushed = settings;
      this.lastSyncedAt = Date.now();
    },
  },
});
