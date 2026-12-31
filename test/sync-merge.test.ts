import { describe, expect, it } from 'vitest';
import {
  mergeAnnotations,
  mergeBookmarks,
  mergeBookState,
  mergeLastWrite,
  type LocalBookState,
  type ServerBookState,
} from '@/sync/merge';

function localState(over: Partial<LocalBookState> = {}): LocalBookState {
  return {
    settings: { theme: 'sepia' },
    readingState: { page: 3, bookmarks: [{ id: 'm1', updatedAt: 100 }] },
    annotations: { '3': { strokes: ['a'] } },
    settingsAt: 1000,
    readingAt: 1000,
    ...over,
  };
}

function serverState(over: Partial<ServerBookState> = {}): ServerBookState {
  return {
    settings: { theme: 'dark' },
    readingState: { page: 9, bookmarks: [{ id: 'm2', updatedAt: 200 }] },
    annotations: { '4': { strokes: ['b'] } },
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...over,
  };
}

describe('mergeLastWrite', () => {
  it('prefers the newer side and ties go to local', () => {
    expect(mergeLastWrite('a', 1, 'b', 2)).toEqual({ value: 'b', source: 'remote' });
    expect(mergeLastWrite('a', 2, 'b', 1)).toEqual({ value: 'a', source: 'local' });
    expect(mergeLastWrite('a', 5, 'b', 5)).toEqual({ value: 'a', source: 'local' });
  });
});

describe('mergeBookmarks', () => {
  it('unions by id and keeps the newest revision of a shared id', () => {
    const local = [
      { id: 'a', updatedAt: 10 },
      { id: 'shared', updatedAt: 50 },
    ];
    const remote = [
      { id: 'b', updatedAt: 20 },
      { id: 'shared', updatedAt: 30 },
    ];
    const merged = mergeBookmarks(local, remote);
    expect(merged.map((m) => m.id)).toEqual(['a', 'b', 'shared']);
    expect(merged.find((m) => m.id === 'shared')!.updatedAt).toBe(50);
  });
});

describe('mergeAnnotations', () => {
  it('unions mark keys, local winning a shared key', () => {
    expect(mergeAnnotations({ k1: 'l', k2: 'l' }, { k2: 'r', k3: 'r' })).toEqual({
      k1: 'l',
      k2: 'l',
      k3: 'r',
    });
  });
});

describe('mergeBookState', () => {
  it('merges settings and reading state by LWW and annotations by key union', () => {
    const merged = mergeBookState(localState({ settingsAt: 2000000000000, readingAt: 2000000000000 }), serverState());
    expect(merged.settings).toEqual({ theme: 'sepia' }); // local newer
    expect(merged.readingState.page).toBe(3); // local newer
    expect((merged.readingState.bookmarks as { id: string }[]).map((b) => b.id)).toEqual(['m1', 'm2']);
    expect(Object.keys(merged.annotations)).toEqual(['3', '4']);
  });

  it('takes the remote side when the server is newer', () => {
    const remote = serverState({ updatedAt: '2027-01-01T00:00:00.000Z' });
    const merged = mergeBookState(localState(), remote);
    expect(merged.settings).toEqual({ theme: 'dark' });
    expect(merged.readingState.page).toBe(9);
  });

  it('keeps local-only and local-newer bookmarks even when remote wins the reading LWW', () => {
    const local = localState({
      settingsAt: 1,
      readingAt: 1,
      readingState: {
        page: 1,
        bookmarks: [
          { id: 'local-only', updatedAt: 100 },
          { id: 'shared', updatedAt: 500 },
        ],
      },
    });
    const remote = serverState({
      updatedAt: '2027-01-01T00:00:00.000Z', // remote wins the reading LWW
      readingState: {
        page: 9,
        bookmarks: [
          { id: 'remote-only', updatedAt: 200 },
          { id: 'shared', updatedAt: 300 },
        ],
      },
    });
    const merged = mergeBookState(local, remote);

    // Remote document wins the page (LWW)…
    expect(merged.readingState.page).toBe(9);
    // …but bookmarks are still a full union with newest-wins per id.
    const ids = (merged.readingState.bookmarks as { id: string }[]).map((b) => b.id);
    expect(ids).toEqual(['local-only', 'remote-only', 'shared']);
    const shared = (merged.readingState.bookmarks as { id: string; updatedAt: number }[]).find((b) => b.id === 'shared')!;
    expect(shared.updatedAt).toBe(500);
  });
});
