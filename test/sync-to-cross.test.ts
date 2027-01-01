// TO cross-verification for the DO-888 client sync library (PR #29).
// Complements the implementation's own tests with edges the delivery suite
// did not pin: legacy cloud rows (empty clientBookId) must never be pulled
// into local storage, and bookmark union must survive even when the remote
// reading document wins last-write-wins.

import { describe, expect, it } from 'vitest';

import type { BookManifest } from '@/api/book-sync';
import { diffManifests, type LocalBookManifest } from '@/sync/manifest';
import { mergeBookState, type LocalBookState, type ServerBookState } from '@/sync/merge';
import { BookSyncEngine, type SyncAdapter } from '@/sync/engine';
import type { BookSyncClient } from '@/api/book-sync';

function serverManifest(partial: Partial<BookManifest>): BookManifest {
  return {
    id: 1,
    clientBookId: '',
    fingerprint: '',
    title: '',
    author: '',
    filename: '',
    mimeType: '',
    sizeBytes: 0,
    source: '',
    syncState: 'synced',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    ...partial,
  };
}

function localManifest(partial: Partial<LocalBookManifest>): LocalBookManifest {
  return {
    clientBookId: 'b1',
    fingerprint: 'fp',
    title: 't',
    author: '',
    filename: 'f.pdf',
    mimeType: 'application/pdf',
    sizeBytes: 1,
    source: 'pdf',
    deleted: false,
    updatedAt: 1000,
    ...partial,
  };
}

describe('diffManifests legacy rows', () => {
  it('ignores legacy server books with empty clientBookId', () => {
    const server = [
      serverManifest({ id: 7, title: 'Legacy A' }),
      serverManifest({ id: 8, title: 'Legacy B' }),
    ];
    const plan = diffManifests([], server);
    expect(plan.pull).toHaveLength(0);
    expect(plan.push).toHaveLength(0);
    expect(plan.removeLocal).toHaveLength(0);
  });

  it('does not let a legacy row shadow a real clientBookId entry', () => {
    const server = [
      serverManifest({ id: 7 }),
      serverManifest({ id: 9, clientBookId: 'b1', updatedAt: '1970-01-01T00:00:00Z' }),
    ];
    const plan = diffManifests([localManifest({ clientBookId: 'b1', updatedAt: 1000 })], server);
    // Local is newer than the real entry: push, and no pull of the legacy row.
    expect(plan.push.map((b) => b.clientBookId)).toEqual(['b1']);
    expect(plan.pull).toHaveLength(0);
  });
});

describe('mergeBookState bookmark survival', () => {
  it('unions bookmarks even when the remote reading document wins LWW', () => {
    const local: LocalBookState = {
      settings: {},
      readingState: { page: 3, bookmarks: [{ id: 'bm-local', updatedAt: 5 }] },
      annotations: {},
      settingsAt: 0,
      readingAt: 1000,
    };
    const remote: ServerBookState = {
      settings: {},
      readingState: { page: 9, bookmarks: [{ id: 'bm-remote', updatedAt: 6 }] },
      annotations: {},
      updatedAt: new Date(2000).toISOString(), // remote newer: wins LWW
    };
    const merged = mergeBookState(local, remote);
    // Remote document wins (page 9)…
    expect(merged.readingState.page).toBe(9);
    // …but the local-only bookmark survives the merge.
    const ids = (merged.readingState.bookmarks as { id: string }[]).map((b) => b.id);
    expect(ids).toContain('bm-local');
    expect(ids).toContain('bm-remote');
  });

  it('keeps the newer revision of a shared bookmark id regardless of LWW side', () => {
    const local: LocalBookState = {
      settings: {},
      readingState: { bookmarks: [{ id: 'bm1', updatedAt: 100, note: 'local-new' }] },
      annotations: {},
      settingsAt: 0,
      readingAt: 0, // remote wins LWW below
    };
    const remote: ServerBookState = {
      settings: {},
      readingState: { bookmarks: [{ id: 'bm1', updatedAt: 50, note: 'remote-old' }] },
      annotations: {},
      updatedAt: new Date(5000).toISOString(),
    };
    const merged = mergeBookState(local, remote);
    const [bm] = merged.readingState.bookmarks as { id: string; note: string }[];
    expect(bm.note).toBe('local-new');
  });
});

describe('engine legacy immunity', () => {
  it('pulls nothing when the server only holds legacy (id-less) rows', async () => {
    const writes: string[] = [];
    const adapter: SyncAdapter = {
      listLocalBooks: async () => [],
      listLocalAssetKinds: async () => [],
      readAsset: async () => null,
      writeAsset: async () => {
        writes.push('asset');
      },
      readLocalState: async () => ({ settings: {}, readingState: {}, annotations: {}, settingsAt: 0, readingAt: 0 }),
      writeBook: async () => {
        writes.push('book');
      },
      writeState: async () => {
        writes.push('state');
      },
      removeBook: async () => {
        writes.push('remove');
      },
    };
    const client: BookSyncClient = {
      base: 'test',
      listManifest: async () => [serverManifest({ id: 3, title: 'Legacy' })],
      putManifest: async () => [],
      getState: async () => {
        throw new Error('must not fetch state of a legacy row');
      },
      putState: async () => {
        throw new Error('unexpected');
      },
      patchState: async () => {
        throw new Error('unexpected');
      },
      listAssets: async () => {
        throw new Error('must not fetch assets of a legacy row');
      },
      uploadAsset: async () => {
        throw new Error('unexpected');
      },
      downloadAsset: async () => {
        throw new Error('must not download legacy assets');
      },
    };
    const engine = new BookSyncEngine(client, adapter);
    const report = await engine.syncNow('token');
    expect(report.pulled).toHaveLength(0);
    expect(report.pushed).toHaveLength(0);
    expect(report.failed).toHaveLength(0);
    expect(writes).toHaveLength(0);
  });
});
