import { describe, expect, it, vi } from 'vitest';
import { createClient } from '@/api/client';
import type { Book } from '@/api/client';

interface Call {
  url: string;
  init: RequestInit;
}

interface MockResponse {
  status: number;
  body?: unknown;
  blob?: Blob;
}

/** A fetch that returns the given responses in order and records its calls. */
function makeFetch(...responses: MockResponse[]) {
  const calls: Call[] = [];
  const fn = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const r = responses.shift() ?? { status: 200, body: {} };
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      json: async () => r.body ?? {},
      blob: async () => r.blob ?? new Blob(['bytes']),
    } as Response;
  });
  return { fn, calls };
}

const book: Book = {
  id: 1,
  title: 'Alice',
  author: 'Carroll',
  filename: 'alice.pdf',
  mimeType: 'application/pdf',
  sizeBytes: 3,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
};

describe('createClient books', () => {
  it('lists books with the bearer token', async () => {
    const { fn, calls } = makeFetch({ status: 200, body: { books: [book] } });
    const c = createClient('http://server/api', fn as unknown as typeof fetch);
    await expect(c.listBooks('tok')).resolves.toEqual({ books: [book] });
    expect(calls[0].url).toBe('http://server/api/books');
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe('Bearer tok');
  });

  it('uploads a file as multipart with title/author', async () => {
    const { fn, calls } = makeFetch({ status: 201, body: { book } });
    const c = createClient('http://server/api', fn as unknown as typeof fetch);
    await expect(c.uploadBook('tok', new Blob(['%PDF-1.4']), { title: 'T', author: 'A' })).resolves.toEqual({ book });

    const init = calls[0].init;
    expect(init.method).toBe('POST');
    expect(calls[0].url).toBe('http://server/api/books');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok');
    const form = init.body as FormData;
    expect(form.get('title')).toBe('T');
    expect(form.get('author')).toBe('A');
    expect(form.get('file')).toBeInstanceOf(Blob);
  });

  it('omits empty title/author from the upload form', async () => {
    const { fn, calls } = makeFetch({ status: 201, body: { book } });
    const c = createClient('http://server/api', fn as unknown as typeof fetch);
    await c.uploadBook('tok', new Blob(['x']), {});
    const form = calls[0].init.body as FormData;
    expect(form.get('title')).toBeNull();
    expect(form.get('author')).toBeNull();
  });

  it('PATCHes a book by an encoded id', async () => {
    const { fn, calls } = makeFetch({ status: 200, body: { book } });
    const c = createClient('http://server/api', fn as unknown as typeof fetch);
    await c.updateBook('tok', 7, { title: 'New' });
    expect(calls[0].init.method).toBe('PATCH');
    expect(calls[0].url).toBe('http://server/api/books/7');
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ title: 'New' });
  });

  it('deletes a book and resolves to nothing', async () => {
    const { fn } = makeFetch({ status: 204 });
    const c = createClient('http://server/api', fn as unknown as typeof fetch);
    await expect(c.deleteBook('tok', 3)).resolves.toBeUndefined();
    expect(fn).toHaveBeenCalledOnce();
  });

  it('downloads a book as a blob', async () => {
    const { fn, calls } = makeFetch({ status: 200, blob: new Blob(['%PDF-1.4']) });
    const c = createClient('http://server/api', fn as unknown as typeof fetch);
    await expect(c.downloadBook('tok', 9)).resolves.toBeInstanceOf(Blob);
    expect(calls[0].url).toBe('http://server/api/books/9/content');
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe('Bearer tok');
  });

  it('turns a download error envelope into an ApiError', async () => {
    const { fn } = makeFetch({ status: 404, body: { error: { code: 'not_found', message: 'book not found' } } });
    const c = createClient('http://server/api', fn as unknown as typeof fetch);
    await expect(c.downloadBook('tok', 9)).rejects.toMatchObject({ status: 404, code: 'not_found' });
    expect(fn).toHaveBeenCalledOnce();
  });

  it('surfaces an upload error as an ApiError', async () => {
    const { fn } = makeFetch({ status: 401, body: { error: { code: 'unauthorized', message: 'no' } } });
    const c = createClient('http://server/api', fn as unknown as typeof fetch);
    await expect(c.uploadBook('tok', new Blob(['x']))).rejects.toMatchObject({
      status: 401,
      code: 'unauthorized',
    });
    expect(fn).toHaveBeenCalledOnce();
  });
});
