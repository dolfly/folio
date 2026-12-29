// A thin HTTP client for the Folio server (DO-784, extended for books in
// DO-788). The web build and the MyGo desktop shell share it; only the base URL
// differs. Inside the shell the page cannot reach the server by a same-origin
// path, so main.go serves the server under the app's own `folio://` scheme at
// `folio://api/…` (see proxy.go), and apiBase() picks that address; a plain
// browser uses its own origin's `/api`.

export interface ApiErrorBody {
  error: { code: string; message: string };
}

/** A non-2xx response from the server, carrying its machine code and message. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

export interface User {
  id: string | number;
  username: string;
  createdAt?: string;
}

export interface AuthResult {
  token: string;
  user: User;
}

export interface SettingsResult {
  settings: Record<string, string>;
  updatedAt?: string;
}

/** A book as the server exposes it (DO-785). `s3_key` and `user_id` never leave the server. */
export interface Book {
  id: number;
  title: string;
  author: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: string;
  updatedAt: string;
}

export interface BookResult {
  book: Book;
}

export interface BookListResult {
  books: Book[];
}

/** The descriptive metadata a client can set for a book. */
export interface BookMeta {
  title?: string;
  author?: string;
}

export interface Client {
  readonly base: string;
  login(username: string, password: string): Promise<AuthResult>;
  register(username: string, password: string): Promise<AuthResult>;
  me(token: string): Promise<{ user: User }>;
  getSettings(token: string): Promise<SettingsResult>;
  putSettings(token: string, settings: Record<string, string>): Promise<SettingsResult>;
  uploadBook(token: string, file: Blob, meta?: BookMeta): Promise<BookResult>;
  listBooks(token: string): Promise<BookListResult>;
  getBook(token: string, id: number | string): Promise<BookResult>;
  updateBook(token: string, id: number | string, meta: BookMeta): Promise<BookResult>;
  deleteBook(token: string, id: number | string): Promise<void>;
  downloadBook(token: string, id: number | string): Promise<Blob>;
}

/** Parse a JSON body, turning the server's error envelope into an ApiError. */
async function jsonResult<T>(res: Response): Promise<T> {
  const data = (await res.json().catch(() => ({}))) as ApiErrorBody | T;
  if (!res.ok) {
    const err = (data as ApiErrorBody).error;
    throw new ApiError(res.status, err?.code ?? 'unknown', err?.message ?? `Request failed (${res.status})`);
  }
  return data as T;
}

export function createClient(base: string, fetchFn: typeof fetch = fetch): Client {
  const url = (path: string) => base.replace(/\/+$/, '') + path;
  const bookPath = (id: number | string) => `/books/${encodeURIComponent(String(id))}`;
  const bearer = (token: string | undefined): Record<string, string> =>
    token ? { Authorization: `Bearer ${token}` } : {};

  async function request<T>(
    method: string,
    path: string,
    opts: { body?: unknown; token?: string } = {},
  ): Promise<T> {
    const headers: Record<string, string> = bearer(opts.token);
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';

    const res = await fetchFn(url(path), {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });

    return jsonResult<T>(res);
  }

  return {
    base,
    login: (username, password) => request('POST', '/auth/login', { body: { username, password } }),
    register: (username, password) => request('POST', '/auth/register', { body: { username, password } }),
    me: (token) => request('GET', '/me', { token }),
    getSettings: (token) => request('GET', '/settings', { token }),
    putSettings: (token, settings) => request('PUT', '/settings', { body: { settings }, token }),

    // Books (DO-785 contract). Upload is multipart so it cannot go through
    // request(); download returns bytes so it parses a Blob, not JSON.
    uploadBook: async (token, file, meta = {}) => {
      const form = new FormData();
      form.append('file', file);
      if (meta.title) form.append('title', meta.title);
      if (meta.author) form.append('author', meta.author);
      const res = await fetchFn(url('/books'), {
        method: 'POST',
        headers: bearer(token),
        body: form,
      });
      return jsonResult<BookResult>(res);
    },
    listBooks: (token) => request('GET', '/books', { token }),
    getBook: (token, id) => request('GET', bookPath(id), { token }),
    updateBook: (token, id, meta) => request('PATCH', bookPath(id), { body: meta, token }),
    deleteBook: async (token, id) => {
      await request('DELETE', bookPath(id), { token });
    },
    downloadBook: async (token, id) => {
      const res = await fetchFn(url(bookPath(id) + '/content'), {
        method: 'GET',
        headers: bearer(token),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as ApiErrorBody;
        const err = data.error;
        throw new ApiError(res.status, err?.code ?? 'unknown', err?.message ?? `Request failed (${res.status})`);
      }
      return res.blob();
    },
  };
}

/**
 * The base URL of the Folio server, chosen for where the SPA is running.
 *
 * Inside the MyGo shell the runtime is injected as `window.mygo`; the page is
 * then on a custom scheme (mygo://localhost on macOS/Linux) or on
 * http://mygo.localhost (Windows), and the server is reached through the
 * `folio` scheme's /api subtree that proxy.go registered: the API lives at
 * folio://localhost/api (or http://folio.localhost/api on Windows), keeping
 * the app's custom scheme `folio` rather than a generic `api`. Outside the
 * shell the web build calls its own origin's `/api` (a reverse proxy or
 * Vite's dev proxy in front of the server), or whatever VITE_API_BASE_URL
 * pins it to.
 */
export function apiBase(): string {
  if (typeof window !== 'undefined') {
    const w = window as unknown as { mygo?: unknown; __mygo?: unknown; location: Location };
    if (w.mygo || w.__mygo) {
      const scheme = w.location.protocol;
      return scheme === 'http:' || scheme === 'https:' ? 'http://folio.localhost/api' : 'folio://localhost/api';
    }
  }
  return import.meta.env?.VITE_API_BASE_URL ?? '/api';
}
