import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Book, Client } from '@/api/client';
import { __setBooksDepsForTesting, useBooksStore } from '@/stores/books';
import { __setAuthDepsForTesting, useAuthStore } from '@/stores/auth';

function makeBook(id: number, title = 'T'): Book {
  return {
    id,
    title,
    author: '',
    filename: 'a.pdf',
    mimeType: 'application/pdf',
    sizeBytes: 100,
    createdAt: 'x',
    updatedAt: 'x',
  };
}

/** An in-memory server for the books API, recording the calls it served. */
function fakeClient() {
  const calls: string[] = [];
  const server: Book[] = [makeBook(1, 'One'), makeBook(2, 'Two')];
  const client: Client = {
    base: 'http://server/api',
    login: () => Promise.resolve({ token: 't', user: { id: 'u', username: 'a' } }),
    register: () => Promise.resolve({ token: 't', user: { id: 'u', username: 'a' } }),
    me: () => Promise.resolve({ user: { id: 'u', username: 'a' } }),
    getSettings: () => Promise.resolve({ settings: {} }),
    putSettings: () => Promise.resolve({ settings: {} }),
    uploadBook: async (_t, _f, meta) => {
      calls.push('upload');
      const b = makeBook(server.length + 1);
      if (meta?.title) b.title = meta.title;
      if (meta?.author) b.author = meta.author;
      server.unshift(b);
      return { book: b };
    },
    listBooks: async () => {
      calls.push('list');
      return { books: server.map((b) => ({ ...b })) };
    },
    getBook: async (_t, id) => ({ book: { ...server.find((b) => b.id === id)! } }),
    updateBook: async (_t, id, meta) => {
      calls.push('update');
      const b = server.find((x) => x.id === id)!;
      if (meta.title !== undefined) b.title = meta.title;
      if (meta.author !== undefined) b.author = meta.author;
      return { book: { ...b } };
    },
    deleteBook: async (_t, id) => {
      calls.push('delete');
      const i = server.findIndex((b) => b.id === id);
      if (i >= 0) server.splice(i, 1);
    },
    downloadBook: async () => {
      calls.push('download');
      return new Blob(['%PDF-1.4']);
    },
  };
  return { client, server, calls };
}

describe('books store', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    // A signed-in session for most tests; individual tests can clear it.
    const auth = useAuthStore();
    __setAuthDepsForTesting(authDepsClient(), new MemoryStorageStub());
    auth.token = 't';
  });

  it('refuses to sync without a token', async () => {
    const { client } = fakeClient();
    __setBooksDepsForTesting(client);
    useAuthStore().token = null;
    const books = useBooksStore();
    await expect(books.refresh()).rejects.toThrow('Sign in to sync books');
  });

  it('refresh() loads the server list and marks it loaded', async () => {
    const { client } = fakeClient();
    __setBooksDepsForTesting(client);
    const books = useBooksStore();
    await books.refresh();
    expect(books.books.map((b) => b.id)).toEqual([1, 2]);
    expect(books.loaded).toBe(true);
  });

  it('upload() puts the new book first', async () => {
    const { client, server } = fakeClient();
    __setBooksDepsForTesting(client);
    const books = useBooksStore();
    await books.refresh();
    const b = await books.upload(new Blob(['x']), 'New', 'Author');
    expect(b.title).toBe('New');
    expect(server[0].title).toBe('New');
    expect(books.books[0].id).toBe(b.id);
  });

  it('updateMeta() replaces the book in the list', async () => {
    const { client } = fakeClient();
    __setBooksDepsForTesting(client);
    const books = useBooksStore();
    await books.refresh();
    const updated = await books.updateMeta(1, 'Edited', 'Someone');
    expect(updated).toMatchObject({ id: 1, title: 'Edited', author: 'Someone' });
    expect(books.books.find((b) => b.id === 1)?.title).toBe('Edited');
  });

  it('remove() drops the book from the list', async () => {
    const { client } = fakeClient();
    __setBooksDepsForTesting(client);
    const books = useBooksStore();
    await books.refresh();
    await books.remove(1);
    expect(books.books.map((b) => b.id)).toEqual([2]);
  });

  it('download() returns the bytes and the book filename', async () => {
    const { client } = fakeClient();
    __setBooksDepsForTesting(client);
    const books = useBooksStore();
    await books.refresh();
    const { blob, filename } = await books.download(1);
    expect(blob).toBeInstanceOf(Blob);
    expect(filename).toBe('a.pdf');
  });
});

/** Minimal auth-store deps: it is never exercised here beyond holding a token. */
function authDepsClient(): Client {
  return {
    base: 'http://server/api',
    login: () => Promise.resolve({ token: 't', user: { id: 'u', username: 'a' } }),
    register: () => Promise.resolve({ token: 't', user: { id: 'u', username: 'a' } }),
    me: () => Promise.resolve({ user: { id: 'u', username: 'a' } }),
    getSettings: () => Promise.resolve({ settings: {} }),
    putSettings: () => Promise.resolve({ settings: {} }),
    uploadBook: () => Promise.reject(new Error('unused')),
    listBooks: () => Promise.reject(new Error('unused')),
    getBook: () => Promise.reject(new Error('unused')),
    updateBook: () => Promise.reject(new Error('unused')),
    deleteBook: () => Promise.reject(new Error('unused')),
    downloadBook: () => Promise.reject(new Error('unused')),
  };
}

/** localStorage is only touched by the auth store's session handling; not used here. */
class MemoryStorageStub {
  getItem(): string | null {
    return null;
  }
  setItem(): void {}
  removeItem(): void {}
  key(): string | null {
    return null;
  }
  get length(): number {
    return 0;
  }
}
