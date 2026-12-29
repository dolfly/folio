import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Client } from '@/api/client';
import {
  applySettings,
  collectSettings,
  isSettingKey,
  settingsEqual,
  syncDecision,
  type StorageLike,
} from '@/api/settings';
import { __setAuthDepsForTesting, useAuthStore } from '@/stores/auth';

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

describe('settings filter', () => {
  it('keeps folio.* keys but not hint/test ones', () => {
    expect(isSettingKey('folio.theme')).toBe(true);
    expect(isSettingKey('folio.hint.welcome')).toBe(false);
    expect(isSettingKey('folio.test.flag')).toBe(false);
    expect(isSettingKey('auth.session')).toBe(false);
    expect(isSettingKey('other')).toBe(false);
  });
});

describe('collectSettings', () => {
  it('returns only the synced keys', () => {
    const s = new MemoryStorage();
    s.setItem('folio.theme', 'dark');
    s.setItem('folio.shelf', 'a,b');
    s.setItem('folio.hint.welcome', 'true');
    s.setItem('auth.session', '{"token":"t"}');
    s.setItem('unrelated', 'x');
    expect(collectSettings(s)).toEqual({ 'folio.theme': 'dark', 'folio.shelf': 'a,b' });
  });
});

describe('applySettings', () => {
  it('writes server keys and drops stale local synced keys', () => {
    const s = new MemoryStorage();
    s.setItem('folio.theme', 'dark');
    s.setItem('folio.gone', 'old');
    s.setItem('auth.session', '{"token":"t"}');
    applySettings(s, { 'folio.theme': 'light', 'folio.shelf': 'a' });
    expect(s.getItem('folio.theme')).toBe('light');
    expect(s.getItem('folio.shelf')).toBe('a');
    expect(s.getItem('folio.gone')).toBeNull();
    expect(s.getItem('auth.session')).toBe('{"token":"t"}');
  });
});

describe('settingsEqual', () => {
  it('ignores key order and compares values only', () => {
    expect(settingsEqual({ 'folio.light.v1': 'a', 'folio.paper.v1': 'b' }, { 'folio.paper.v1': 'b', 'folio.light.v1': 'a' })).toBe(true);
    expect(settingsEqual({ 'folio.light.v1': 'a' }, { 'folio.light.v1': 'a' })).toBe(true);
    expect(settingsEqual({}, {})).toBe(true);
  });
  it('detects a different value, a missing key, and an extra key', () => {
    expect(settingsEqual({ 'folio.light.v1': 'a' }, { 'folio.light.v1': 'b' })).toBe(false);
    expect(settingsEqual({ 'folio.light.v1': 'a', 'folio.paper.v1': 'b' }, { 'folio.light.v1': 'a' })).toBe(false);
    expect(settingsEqual({ 'folio.light.v1': 'a' }, { 'folio.light.v1': 'a', 'folio.paper.v1': 'b' })).toBe(false);
  });
});

describe('syncDecision', () => {
  it('pulls when the server has settings', () => {
    expect(syncDecision({ 'folio.theme': 'dark' }, { 'folio.theme': 'light' })).toEqual({
      direction: 'pull',
      settings: { 'folio.theme': 'light' },
    });
  });
  it('pushes when the server is empty', () => {
    expect(syncDecision({ 'folio.theme': 'dark' }, {})).toEqual({
      direction: 'push',
      settings: { 'folio.theme': 'dark' },
    });
  });
});

/** A client backed by an in-memory server, recording what it served. */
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
    // Books methods are part of the Client contract (DO-788) but are never
    // exercised by the settings sync under test.
    uploadBook: () => Promise.reject(new Error('unused')),
    listBooks: () => Promise.reject(new Error('unused')),
    getBook: () => Promise.reject(new Error('unused')),
    updateBook: () => Promise.reject(new Error('unused')),
    deleteBook: () => Promise.reject(new Error('unused')),
    downloadBook: () => Promise.reject(new Error('unused')),
  };
  return { client, server, calls };
}

describe('auth store sync', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it('pushes local settings when the server is empty', async () => {
    const storage = new MemoryStorage();
    storage.setItem('folio.theme', 'dark');
    const { client, server } = fakeServer({});
    __setAuthDepsForTesting(client, storage);
    const auth = useAuthStore();
    auth.token = 't';

    expect(await auth.syncNow()).toBe('push');
    expect(server.settings).toEqual({ 'folio.theme': 'dark' });
  });

  it('pulls server settings and applies them locally', async () => {
    const storage = new MemoryStorage();
    storage.setItem('folio.theme', 'dark');
    const { client } = fakeServer({ 'folio.theme': 'light', 'folio.shelf': 'a' });
    __setAuthDepsForTesting(client, storage);
    const auth = useAuthStore();
    auth.token = 't';

    expect(await auth.syncNow()).toBe('pull');
    expect(storage.getItem('folio.theme')).toBe('light');
    expect(storage.getItem('folio.shelf')).toBe('a');
  });

  it('reports unchanged when local and server already match', async () => {
    const storage = new MemoryStorage();
    storage.setItem('folio.theme', 'dark');
    const { client } = fakeServer({ 'folio.theme': 'dark' });
    __setAuthDepsForTesting(client, storage);
    const auth = useAuthStore();
    auth.token = 't';

    expect(await auth.syncNow()).toBe('unchanged');
  });

  it('reports unchanged when local key order differs from server order (DO-774)', async () => {
    const storage = new MemoryStorage();
    // Local enumeration order: light first, paper second.
    storage.setItem('folio.light.v1', 'a');
    storage.setItem('folio.paper.v1', 'b');
    // Server returns the same values but in the opposite (sorted-key) order.
    const { client, calls } = fakeServer({ 'folio.paper.v1': 'b', 'folio.light.v1': 'a' });
    __setAuthDepsForTesting(client, storage);
    const auth = useAuthStore();
    auth.token = 't';

    expect(await auth.syncNow()).toBe('unchanged');
    expect(calls).toEqual(['get']); // no spurious PUT, and no reload triggered by a 'pull'
  });

  it('deduplicates pushSettings against the last pushed map', async () => {
    const storage = new MemoryStorage();
    const { client, calls } = fakeServer({});
    __setAuthDepsForTesting(client, storage);
    const auth = useAuthStore();
    auth.token = 't';

    await auth.pushSettings();
    await auth.pushSettings();
    expect(calls.filter((c) => c === 'put')).toHaveLength(1);

    storage.setItem('folio.theme', 'dark');
    await auth.pushSettings();
    expect(calls.filter((c) => c === 'put')).toHaveLength(2);
  });

  it('does not re-push when only the local key order changed (DO-774)', async () => {
    const storage = new MemoryStorage();
    storage.setItem('folio.light.v1', 'a');
    storage.setItem('folio.paper.v1', 'b');
    const { client, server, calls } = fakeServer({});
    __setAuthDepsForTesting(client, storage);
    const auth = useAuthStore();
    auth.token = 't';

    await auth.pushSettings();
    expect(calls.filter((c) => c === 'put')).toHaveLength(1);

    // Rebuild local storage in a different key order with the same values; the
    // stored map content must still be considered unchanged.
    const reordered = new MemoryStorage();
    for (const [k, v] of Object.entries(server.settings).reverse()) reordered.setItem(k, v);
    __setAuthDepsForTesting(client, reordered);
    await auth.pushSettings();
    expect(calls.filter((c) => c === 'put')).toHaveLength(1);
  });

  it('restore() loads a saved session and ignores a malformed one', () => {
    const storage = new MemoryStorage();
    const { client } = fakeServer({});
    __setAuthDepsForTesting(client, storage);
    const auth = useAuthStore();

    storage.setItem('auth.session', JSON.stringify({ token: 't', user: { id: 'u1', username: 'alice' } }));
    auth.restore();
    expect(auth.token).toBe('t');
    expect(auth.user?.username).toBe('alice');

    storage.setItem('auth.session', 'not-json');
    auth.restore();
    expect(auth.token).toBe('t'); // the unreadable session leaves the state untouched
  });
});
