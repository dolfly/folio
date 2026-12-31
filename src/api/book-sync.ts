// Client for the book cloud-sync API (DO-888). It mirrors the server contract
// in server/internal/api/booksync.go and is kept separate from the older
// createClient() surface (src/api/client.ts) so existing stores and their test
// fakes don't change shape. The web build and the MyGo desktop shell share it;
// only the base URL differs, via the same apiBase() selection.

export interface BookManifest {
  id: number;
  clientBookId: string;
  fingerprint: string;
  title: string;
  author: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  source: string;
  syncState: string;
  deletedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

/** A manifest to push; `deleted: true` writes a soft-delete tombstone. */
export interface BookManifestInput {
  clientBookId: string;
  fingerprint: string;
  title: string;
  author: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  source: string;
  deleted?: boolean;
}

/** Per-book structured state: three JSON documents, merged client-side. */
export interface BookState {
  settings: Record<string, unknown>;
  readingState: Record<string, unknown>;
  annotations: Record<string, unknown>;
  updatedAt?: string;
}

export interface BookStateInput {
  settings?: Record<string, unknown>;
  readingState?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

/** An asset revision as the server exposes it (sha256 for post-download checks). */
export interface BookAsset {
  kind: string;
  revision: number;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  updatedAt: string;
}

export interface BookSyncClient {
  readonly base: string;
  listManifest(token: string): Promise<BookManifest[]>;
  putManifest(token: string, books: BookManifestInput[]): Promise<BookManifest[]>;
  getState(token: string, id: number | string): Promise<BookState>;
  putState(token: string, id: number | string, state: BookStateInput): Promise<BookState>;
  patchState(token: string, id: number | string, state: BookStateInput): Promise<BookState>;
  listAssets(token: string, id: number | string): Promise<BookAsset[]>;
  uploadAsset(token: string, id: number | string, kind: string, file: Blob): Promise<BookAsset>;
  downloadAsset(token: string, id: number | string, kind: string, revision?: number): Promise<Blob>;
}

interface ApiErrorBody {
  error: { code: string; message: string };
}

/** A non-2xx response carrying the server's machine code and message. */
export class BookSyncApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'BookSyncApiError';
    this.status = status;
    this.code = code;
  }
}

async function jsonResult<T>(res: Response): Promise<T> {
  const data = (await res.json().catch(() => ({}))) as ApiErrorBody | T;
  if (!res.ok) {
    const err = (data as ApiErrorBody).error;
    throw new BookSyncApiError(res.status, err?.code ?? 'unknown', err?.message ?? `Request failed (${res.status})`);
  }
  return data as T;
}

export function createBookSyncClient(base: string, fetchFn: typeof fetch = fetch): BookSyncClient {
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
    listManifest: (token) => request<{ books: BookManifest[] }>('GET', '/books/sync/manifest', { token }).then((r) => r.books),
    putManifest: (token, books) =>
      request<{ books: BookManifest[] }>('PUT', '/books/sync/manifest', { body: { books }, token }).then((r) => r.books),
    getState: (token, id) => request<BookState>('GET', bookPath(id) + '/state', { token }),
    putState: (token, id, state) => request<BookState>('PUT', bookPath(id) + '/state', { body: state, token }),
    patchState: (token, id, state) => request<BookState>('PATCH', bookPath(id) + '/state', { body: state, token }),
    listAssets: (token, id) =>
      request<{ assets: BookAsset[] }>('GET', bookPath(id) + '/assets', { token }).then((r) => r.assets),
    uploadAsset: async (token, id, kind, file) => {
      const form = new FormData();
      form.append('file', file, kind);
      const res = await fetchFn(url(bookPath(id) + '/assets/' + encodeURIComponent(kind)), {
        method: 'PUT',
        headers: bearer(token),
        body: form,
      });
      const r = await jsonResult<{ asset: BookAsset }>(res);
      return r.asset;
    },
    downloadAsset: async (token, id, kind, revision) => {
      const qs = revision && revision > 0 ? `?revision=${revision}` : '';
      const res = await fetchFn(url(bookPath(id) + '/assets/' + encodeURIComponent(kind) + qs), {
        method: 'GET',
        headers: bearer(token),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as ApiErrorBody;
        const err = data.error;
        throw new BookSyncApiError(res.status, err?.code ?? 'unknown', err?.message ?? `Request failed (${res.status})`);
      }
      return res.blob();
    },
  };
}
