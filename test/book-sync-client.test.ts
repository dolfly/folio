import { describe, expect, it, vi } from 'vitest';
import { createBookSyncClient } from '@/api/book-sync';

interface MockResponse {
  status: number;
  body?: unknown;
  blob?: Blob;
}

function makeFetch(...responses: MockResponse[]) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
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

const auth = (init: RequestInit) => (init.headers as Record<string, string>).Authorization;

describe('createBookSyncClient', () => {
  it('lists manifests with a bearer token', async () => {
    const { fn, calls } = makeFetch({ status: 200, body: { books: [] } });
    const c = createBookSyncClient('http://server/api', fn as unknown as typeof fetch);
    await expect(c.listManifest('tok')).resolves.toEqual([]);
    expect(calls[0].url).toBe('http://server/api/books/sync/manifest');
    expect(auth(calls[0].init)).toBe('Bearer tok');
  });

  it('puts manifests as a JSON body', async () => {
    const book = {
      id: 1,
      clientBookId: 'b1',
      fingerprint: 'fp',
      title: 'T',
      author: '',
      filename: 'a.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 1,
      source: 'pdf',
      syncState: 'synced',
      deletedAt: null,
      createdAt: 'x',
      updatedAt: 'x',
    };
    const { fn, calls } = makeFetch({ status: 200, body: { books: [book] } });
    const c = createBookSyncClient('http://server/api', fn as unknown as typeof fetch);
    const res = await c.putManifest('tok', [
      { clientBookId: 'b1', fingerprint: 'fp', title: 'T', author: '', filename: 'a.pdf', mimeType: 'application/pdf', sizeBytes: 1, source: 'pdf' },
    ]);
    expect(res).toEqual([book]);
    expect(calls[0].init.method).toBe('PUT');
    expect((calls[0].init.body as string).includes('"clientBookId"')).toBe(true);
  });

  it('reads and writes book state', async () => {
    const { fn } = makeFetch(
      { status: 200, body: { settings: {}, readingState: {}, annotations: {} } },
      { status: 200, body: { settings: { a: 1 }, readingState: {}, annotations: {} } },
    );
    const c = createBookSyncClient('http://server/api', fn as unknown as typeof fetch);
    await c.getState('tok', 3);
    await c.putState('tok', 3, { settings: { a: 1 } });
  });

  it('uploads an asset as multipart', async () => {
    const { fn, calls } = makeFetch({ status: 201, body: { asset: { kind: 'original', revision: 1, mimeType: '', sizeBytes: 2, sha256: 'x', updatedAt: 'x' } } });
    const c = createBookSyncClient('http://server/api', fn as unknown as typeof fetch);
    await c.uploadAsset('tok', 3, 'original', new Blob(['hi']));
    expect(calls[0].url).toBe('http://server/api/books/3/assets/original');
    expect(calls[0].init.method).toBe('PUT');
    expect(calls[0].init.body).toBeInstanceOf(FormData);
  });

  it('downloads an asset as bytes', async () => {
    const { fn, calls } = makeFetch({ status: 200, blob: new Blob(['data']) });
    const c = createBookSyncClient('http://server/api', fn as unknown as typeof fetch);
    const blob = await c.downloadAsset('tok', 3, 'original', 2);
    expect(await blob.text()).toBe('data');
    expect(calls[0].url).toBe('http://server/api/books/3/assets/original?revision=2');
  });
});
