import { defineStore } from 'pinia';
import { ApiError, apiBase, createClient, type Book, type Client } from '@/api/client';
import { downloadFilename } from '@/api/books';
import { useAuthStore } from '@/stores/auth';

/**
 * The cloud bookshelf (DO-788): the list of books the server holds for the
 * signed-in user, and the actions to keep it in step — upload, describe,
 * download, delete. The local shelf the engine renders stays the engine's;
 * this store is the view onto `/api/books` and the client for its UI.
 */

let client: Client | null = null;

function getClient(): Client {
  if (!client) client = createClient(apiBase());
  return client;
}

/** The message to show for a failed books call: the server's, or a generic one. */
function errorMessage(e: unknown): string {
  return e instanceof ApiError ? e.message : 'Could not reach the server';
}

/** Test seam: swap the client the store uses, without network/global state. */
export function __setBooksDepsForTesting(c: Client) {
  client = c;
}

export interface Download {
  blob: Blob;
  filename: string;
}

export const useBooksStore = defineStore('books', {
  state: () => ({
    books: [] as Book[],
    loaded: false,
    busy: false,
    error: null as string | null,
  }),

  getters: {
    count: (s) => s.books.length,
  },

  actions: {
    /** The signed-in user's token, from the auth store (null when signed out). */
    _token(): string | null {
      return useAuthStore().token;
    },

    _requireToken(): string {
      const token = this._token();
      if (!token) throw new Error('Sign in to sync books');
      return token;
    },

    /** Pull the server's book list (newest first) into the store. */
    async refresh() {
      const token = this._requireToken();
      this.busy = true;
      this.error = null;
      try {
        const { books } = await getClient().listBooks(token);
        this.books = books;
        this.loaded = true;
      } catch (e) {
        this.error = errorMessage(e);
        throw e;
      } finally {
        this.busy = false;
      }
    },

    /** Upload a book file with optional title/author; returns the new book. */
    async upload(file: Blob, title = '', author = ''): Promise<Book> {
      const token = this._requireToken();
      this.busy = true;
      this.error = null;
      try {
        const { book } = await getClient().uploadBook(token, file, { title, author });
        this.books = [book, ...this.books.filter((b) => b.id !== book.id)];
        this.loaded = true;
        return book;
      } catch (e) {
        this.error = errorMessage(e);
        throw e;
      } finally {
        this.busy = false;
      }
    },

    /** Change a book's title/author; returns the updated book. */
    async updateMeta(id: number, title: string, author: string): Promise<Book> {
      const token = this._requireToken();
      this.busy = true;
      this.error = null;
      try {
        const { book } = await getClient().updateBook(token, id, { title, author });
        this.books = this.books.map((b) => (b.id === book.id ? book : b));
        return book;
      } catch (e) {
        this.error = errorMessage(e);
        throw e;
      } finally {
        this.busy = false;
      }
    },

    /** Remove a book (its S3 object and metadata) from the server. */
    async remove(id: number): Promise<void> {
      const token = this._requireToken();
      this.busy = true;
      this.error = null;
      try {
        await getClient().deleteBook(token, id);
        this.books = this.books.filter((b) => b.id !== id);
      } catch (e) {
        this.error = errorMessage(e);
        throw e;
      } finally {
        this.busy = false;
      }
    },

    /**
     * Fetch a book's bytes and the name to save them under. The DOM side (the
     * panel) turns the blob into a download; the store stays free of DOM so it
     * can be unit-tested in Node.
     */
    async download(id: number): Promise<Download> {
      const token = this._requireToken();
      const book = this.books.find((b) => b.id === id);
      const blob = await getClient().downloadBook(token, id);
      return { blob, filename: downloadFilename(book ?? {}) };
    },
  },
});
