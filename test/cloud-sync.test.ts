import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Client } from '@/api/client';
import { collectSettings, type StorageLike } from '@/api/settings';
import { canSync, __setCloudSyncDepsForTesting, useCloudSyncStore } from '@/stores/cloudSync';
import { __setAuthDepsForTesting, useAuthStore } from '@/stores/auth';
import { useAppStore } from '@/stores/app';

/** A minimal in-memory storage with the same shape as localStorage. */
class MemoryStorage implements StorageLike {
  private map = new Map<string, string>();
  get length() {
    return this.map.size;
  }
  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null;
  }
  getItem(key: string): string | null {
    return this.map.has(key) ? (this.map.get(key) as string) : null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
}

/** A client backed by an in-memory settings document, recording the calls it served. */
function fakeServer(serverSettings: Record<string, string>) {
  const server = { settings: serverSettings };
  const calls: string[] = [];
  const client: Client = {
    base: 'http://server/api',
    login: () => Promise.resolve({ token: 't', user: { id: 'u1', username: 'alice' } }),
    register: () => Promise.resolve({ token: 't', user: { id: 'u1', username: 'alice' } }),
    me: () => Promise.resolve({ user: { id: 'u1', username: 'alice' } }),
    getSettings: () => {
      calls.push('get');
      return Promise.resolve({ settings: { ...server.settings } });
    },
    putSettings: (_token, settings) => {
      calls.push('put');
      server.settings = { ...settings };
      return Promise.resolve({ settings: { ...settings } });
    },
    uploadBook: () => Promise.reject(new Error('unused')),
    listBooks: () => Promise.reject(new Error('unused')),
    getBook: () => Promise.reject(new Error('unused')),
    updateBook: () => Promise.reject(new Error('unused')),
    deleteBook: () => Promise.reject(new Error('unused')),
    downloadBook: () => Promise.reject(new Error('unused')),
  };
  return { client, server, calls };
}

describe('cloudSync switch', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it('defaults to off and stays local', () => {
    const s = new MemoryStorage();
    __setCloudSyncDepsForTesting(s);
    const cloud = useCloudSyncStore();
    cloud.restore();
    expect(cloud.enabled).toBe(false);
  });

  it('restores an enabled switch', () => {
    const s = new MemoryStorage();
    s.setItem('cloudSync.enabled', '1');
    __setCloudSyncDepsForTesting(s);
    const cloud = useCloudSyncStore();
    cloud.restore();
    expect(cloud.enabled).toBe(true);
  });

  it('persists on and off', () => {
    const s = new MemoryStorage();
    __setCloudSyncDepsForTesting(s);
    const cloud = useCloudSyncStore();

    cloud.setEnabled(true);
    expect(s.getItem('cloudSync.enabled')).toBe('1');

    cloud.setEnabled(false);
    expect(s.getItem('cloudSync.enabled')).toBeNull();
  });

  it('is never swept by the settings sync (no folio.* loop)', () => {
    const s = new MemoryStorage();
    s.setItem('cloudSync.enabled', '1');
    s.setItem('folio.theme', 'dark');
    expect(collectSettings(s)).toEqual({ 'folio.theme': 'dark' });
  });
});

describe('canSync policy', () => {
  it('only allows a sync when the switch is on AND a session exists', () => {
    expect(canSync(false, false)).toBe(false);
    expect(canSync(false, true)).toBe(false); // token but switch off: no push
    expect(canSync(true, false)).toBe(false); // switch on but no session: no request
    expect(canSync(true, true)).toBe(true);
  });
});

describe('auth store and cloud sync', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it('login runs the first sync only after the session is established', async () => {
    const storage = new MemoryStorage();
    const { client, calls } = fakeServer({});
    __setAuthDepsForTesting(client, storage);
    const auth = useAuthStore();

    expect(auth.token).toBeNull();
    await auth.login('alice', 'password');
    expect(auth.token).toBe('t');
    expect(calls).toContain('get'); // first pull/push happens as part of login
    expect(auth.lastSyncedAt).not.toBeNull();
  });

  it('records the last sync time and clears it on logout', async () => {
    const storage = new MemoryStorage();
    const { client } = fakeServer({});
    __setAuthDepsForTesting(client, storage);
    const auth = useAuthStore();
    auth.token = 't';

    expect(auth.lastSyncedAt).toBeNull();
    await auth.pushSettings();
    expect(typeof auth.lastSyncedAt).toBe('number');

    await auth.logout();
    expect(auth.lastSyncedAt).toBeNull();
  });

  it('logout clears the session and the saved token', async () => {
    const storage = new MemoryStorage();
    const { client } = fakeServer({});
    __setAuthDepsForTesting(client, storage);
    const auth = useAuthStore();

    await auth.login('alice', 'password');
    expect(auth.token).toBe('t');
    expect(storage.getItem('auth.session')).not.toBeNull();

    await auth.logout();
    expect(auth.token).toBeNull();
    expect(auth.user).toBeNull();
    expect(auth.lastSyncedAt).toBeNull();
    expect(storage.getItem('auth.session')).toBeNull();
  });
});

describe('settings mount bridge', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it('bumps the mount key on every settings-open event so the Teleport re-resolves', () => {
    const app = useAppStore();
    expect(app.settingsOpen).toBe(false);
    expect(app.settingsMount).toBe(0);

    // Opening Settings for the first time.
    app.setSettingsOpen(true);
    expect(app.settingsOpen).toBe(true);
    expect(app.settingsMount).toBe(1);

    // A repeated 'settings' event (the engine rebuilds the panel body on a
    // language switch) must still bump the key, so the Teleport re-mounts into
    // the fresh #cloud-sync-mount node instead of the detached old one.
    app.setSettingsOpen(true);
    expect(app.settingsMount).toBe(2);

    // Closing the panel clears the flag but does not bump.
    app.setSettingsOpen(false);
    expect(app.settingsOpen).toBe(false);
    expect(app.settingsMount).toBe(2);
  });
});
