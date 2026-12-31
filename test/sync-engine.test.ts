import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { BookSyncEngine, type SyncAdapter } from '@/sync/engine';
import type { BookAsset, BookManifest, BookState, BookSyncClient } from '@/api/book-sync';
import type { LocalBookManifest } from '@/sync/manifest';
import type { LocalBookState, MergedBookState } from '@/sync/merge';

const shaHex = (s: string) => createHash('sha256').update(s).digest('hex');

function localBook(over: Partial<LocalBookManifest> = {}): LocalBookManifest {
  return {
    clientBookId: 'b1',
    fingerprint: 'fp',
    title: 'T',
    author: '',
    filename: 'a.pdf',
    mimeType: 'application/pdf',
    sizeBytes: 5,
    source: 'pdf',
    deleted: false,
    updatedAt: 1000,
    ...over,
  };
}

function memoryAdapter(initial: { books?: LocalBookManifest[]; assets?: Record<string, Record<string, Blob>>; states?: Record<string, LocalBookState> } = {}) {
  const books = new Map((initial.books ?? []).map((b) => [b.clientBookId, b]));
  const assets = new Map<string, Map<string, Blob>>();
  for (const [id, m] of Object.entries(initial.assets ?? {})) assets.set(id, new Map(Object.entries(m)));
  const states = new Map(Object.entries(initial.states ?? {}));

  const writtenBooks: BookManifest[] = [];
  const writtenStates: Array<[string, MergedBookState]> = [];
  const writtenAssets: Array<[string, string, Blob]> = [];
  const removed: string[] = [];

  const adapter: SyncAdapter = {
    async listLocalBooks() {
      return Array.from(books.values());
    },
    async listLocalAssetKinds(id) {
      return Array.from(assets.get(id)?.keys() ?? []);
    },
    async readAsset(id, kind) {
      return assets.get(id)?.get(kind) ?? null;
    },
    async writeAsset(id, kind, blob) {
      writtenAssets.push([id, kind, blob]);
    },
    async readLocalState(id) {
      return states.get(id) ?? { settings: {}, readingState: {}, annotations: {}, settingsAt: 0, readingAt: 0 };
    },
    async writeBook(m) {
      writtenBooks.push(m);
    },
    async writeState(id, s) {
      writtenStates.push([id, s]);
    },
    async removeBook(id) {
      removed.push(id);
    },
  };
  return { adapter, writtenBooks, writtenStates, writtenAssets, removed };
}

function fakeClient(over: { serverBooks?: BookManifest[]; serverAssets?: BookAsset[]; serverState?: BookState } = {}) {
  const serverBooks = over.serverBooks ?? [];
  const serverAssets = over.serverAssets ?? [];
  const serverState: BookState = over.serverState ?? { settings: {}, readingState: {}, annotations: {} };

  const calls = { putManifest: 0, putState: 0, listAssets: 0, uploadAsset: 0, downloadAsset: 0 };
  const uploaded: Array<{ kind: string; blob: Blob }> = [];

  const client: BookSyncClient = {
    base: 'http://server/api',
    async listManifest() {
      return serverBooks;
    },
    async putManifest(_token, books) {
      calls.putManifest += 1;
      return books
        .filter((b) => !b.deleted)
        .map((b, i) => ({
          id: i + 1,
          clientBookId: b.clientBookId,
          fingerprint: b.fingerprint,
          title: b.title,
          author: b.author,
          filename: b.filename,
          mimeType: b.mimeType,
          sizeBytes: b.sizeBytes,
          source: b.source,
          syncState: 'synced',
          deletedAt: null,
          createdAt: 'x',
          updatedAt: 'x',
        }));
    },
    async getState() {
      return serverState;
    },
    async putState() {
      calls.putState += 1;
      return serverState;
    },
    async patchState() {
      return serverState;
    },
    async listAssets() {
      calls.listAssets += 1;
      return serverAssets;
    },
    async uploadAsset(_token, _id, kind, blob) {
      calls.uploadAsset += 1;
      uploaded.push({ kind, blob });
      return { kind, revision: 1, mimeType: '', sizeBytes: blob.size, sha256: shaHex(await blob.text()), updatedAt: 'x' };
    },
    async downloadAsset() {
      calls.downloadAsset += 1;
      return new Blob(['downloaded']);
    },
  };
  return { client, calls, uploaded };
}

describe('BookSyncEngine', () => {
  it('pushes a new local book with its state and assets', async () => {
    const { adapter, writtenStates } = memoryAdapter({
      books: [localBook()],
      assets: { b1: { original: new Blob(['hello']) } },
      states: { b1: { settings: { theme: 'sepia' }, readingState: { page: 1 }, annotations: {}, settingsAt: 1, readingAt: 1 } },
    });
    const { client, calls, uploaded } = fakeClient();

    const engine = new BookSyncEngine(client, adapter);
    const report = await engine.syncNow('tok');

    expect(calls.putManifest).toBe(1);
    expect(calls.putState).toBe(1);
    expect(calls.uploadAsset).toBe(1);
    expect(uploaded[0].kind).toBe('original');
    expect(report.pushed).toEqual(['b1']);
    expect(report.pulled).toEqual([]);
    expect(writtenStates).toHaveLength(0);
  });

  it('pulls a new server book with state and assets', async () => {
    const serverBook: BookManifest = {
      id: 7,
      clientBookId: 'b9',
      fingerprint: 'fp',
      title: 'Remote',
      author: '',
      filename: 'r.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 3,
      source: 'pdf',
      syncState: 'synced',
      deletedAt: null,
      createdAt: 'x',
      updatedAt: '2027-01-01T00:00:00.000Z',
    };
    const { adapter, writtenBooks, writtenStates, writtenAssets } = memoryAdapter();
    const { client, calls } = fakeClient({
      serverBooks: [serverBook],
      serverAssets: [{ kind: 'original', revision: 1, mimeType: 'application/pdf', sizeBytes: 3, sha256: 'x', updatedAt: 'x' }],
      serverState: { settings: { theme: 'dark' }, readingState: { page: 5 }, annotations: {}, updatedAt: '2027-01-01T00:00:00.000Z' },
    });

    const engine = new BookSyncEngine(client, adapter);
    const report = await engine.syncNow('tok');

    expect(report.pulled).toEqual(['b9']);
    expect(report.pushed).toEqual([]);
    expect(writtenBooks.map((b) => b.clientBookId)).toEqual(['b9']);
    expect(writtenStates[0][1].settings).toEqual({ theme: 'dark' });
    expect(writtenAssets).toEqual([['b9', 'original', expect.any(Blob)]]);
    expect(calls.downloadAsset).toBe(1);
  });

  it('skips re-uploading an unchanged asset', async () => {
    const blob = new Blob(['hello']);
    const { adapter } = memoryAdapter({
      books: [localBook()],
      assets: { b1: { original: blob } },
      states: { b1: { settings: {}, readingState: {}, annotations: {}, settingsAt: 1, readingAt: 1 } },
    });
    const { client, calls } = fakeClient({
      serverAssets: [{ kind: 'original', revision: 1, mimeType: 'application/pdf', sizeBytes: 5, sha256: shaHex('hello'), updatedAt: 'x' }],
    });

    const engine = new BookSyncEngine(client, adapter);
    await engine.syncNow('tok');

    expect(calls.uploadAsset).toBe(0);
    expect(calls.putState).toBe(1);
  });

  it('removes local copies of server-tombstoned books', async () => {
    const { adapter, removed } = memoryAdapter({ books: [localBook()] });
    const { client } = fakeClient({
      serverBooks: [
        {
          id: 7,
          clientBookId: 'b1',
          fingerprint: 'fp',
          title: 'T',
          author: '',
          filename: 'a.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 5,
          source: 'pdf',
          syncState: 'deleted',
          deletedAt: '2027-01-01T00:00:00.000Z',
          createdAt: 'x',
          updatedAt: 'x',
        },
      ],
    });

    const engine = new BookSyncEngine(client, adapter);
    const report = await engine.syncNow('tok');

    expect(removed).toEqual(['b1']);
    expect(report.removed).toEqual(['b1']);
  });
});
