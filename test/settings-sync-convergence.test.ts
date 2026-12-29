// TO supplementary convergence tests for DO-774 (the settings-sync reload
// loop). PR #13 fixed the order-sensitive comparison and added unit coverage;
// these tests guard the *convergence* properties the incident proved matter:
// a sync must settle after one pass, or a reload loop never self-heals.
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Client } from '@/api/client';
import type { StorageLike } from '@/api/settings';
import { __setAuthDepsForTesting, useAuthStore } from '@/stores/auth';

/** In-memory storage faithful to localStorage: re-setting a key keeps its
 * enumeration position, and every mutating call is counted. */
class MemoryStorage implements StorageLike {
  private map = new Map<string, string>();
  writes = 0;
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
    this.writes++;
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.writes++;
    this.map.delete(key);
  }
}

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

describe('settings sync convergence (TO, DO-774)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it('still pulls a genuinely different value when only the order matches (no over-dedup)', async () => {
    const storage = new MemoryStorage();
    storage.setItem('folio.light.v1', 'a');
    storage.setItem('folio.paper.v1', 'STALE');
    // Same values as local except paper.v1, and in the opposite key order.
    const { client } = fakeServer({ 'folio.paper.v1': 'b', 'folio.light.v1': 'a' });
    __setAuthDepsForTesting(client, storage);
    const auth = useAuthStore();
    auth.token = 't';

    expect(await auth.syncNow()).toBe('pull');
    expect(storage.getItem('folio.paper.v1')).toBe('b');
    expect(storage.getItem('folio.light.v1')).toBe('a');
  });

  it('settles after one genuine pull: the post-reload startup sync is a no-op', async () => {
    const storage = new MemoryStorage();
    storage.setItem('folio.light.v1', 'a');
    storage.setItem('folio.paper.v1', 'STALE');
    const { client, calls } = fakeServer({ 'folio.paper.v1': 'b', 'folio.light.v1': 'a' });
    __setAuthDepsForTesting(client, storage);
    const auth = useAuthStore();
    auth.token = 't';

    // First startup: a real difference pulls and the page reloads (main.ts).
    expect(await auth.syncNow()).toBe('pull');

    // Second startup on the rewritten localStorage must see no difference at
    // all — otherwise the reload loop never ends (the DO-774 incident).
    storage.writes = 0;
    expect(await auth.syncNow()).toBe('unchanged');
    expect(calls.filter((c) => c === 'put')).toHaveLength(0);
    expect(storage.writes).toBe(0);
  });

  it('converges when the server gains a key under a different enumeration order', async () => {
    const storage = new MemoryStorage();
    storage.setItem('folio.paper.v1', 'b');
    storage.setItem('folio.light.v1', 'a');
    // Server has a third key; its sorted order differs from local enumeration,
    // which is exactly the shape that looped for multi-key accounts.
    const { client } = fakeServer({ 'folio.light.v1': 'a', 'folio.paper.v1': 'b', 'folio.room.v1': 'c' });
    __setAuthDepsForTesting(client, storage);
    const auth = useAuthStore();
    auth.token = 't';

    expect(await auth.syncNow()).toBe('pull');
    expect(storage.getItem('folio.room.v1')).toBe('c');

    storage.writes = 0;
    expect(await auth.syncNow()).toBe('unchanged');
    expect(storage.writes).toBe(0);
  });
});
