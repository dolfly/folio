import { describe, expect, it } from 'vitest';
import {
  activityTime,
  annotationsToMarks,
  applyState,
  bookmarksToRemote,
  bookToState,
  marksToAnnotations,
  readTypesetMap,
  remoteToPages,
  sourceOf,
  writeTypesetMap,
  type LocalBook,
} from '@/sync/indexeddb-adapter';

function book(over: Partial<LocalBook> = {}): LocalBook {
  return {
    id: 'b1',
    title: 'T',
    author: '',
    fileName: 'a.pdf',
    size: 5,
    addedAt: 1000,
    openedAt: 2000,
    bookmarks: [3, 7],
    look: { cloth: 'blue' },
    ...over,
  };
}

describe('indexeddb sync adapter — pure mapping', () => {
  it('derives the source tag from the made-from name, else pdf', () => {
    expect(sourceOf(book(), null)).toBe('pdf');
    expect(sourceOf(book(), { id: 'b1', srcName: 'notes.txt' })).toBe('txt');
    expect(sourceOf(book(), { id: 'b1', srcName: 'book.epub' })).toBe('epub');
    expect(sourceOf(book({ source: 'md' }), null)).toBe('md');
  });

  it('activity time is the max of openedAt/addedAt/syncedAt', () => {
    expect(activityTime(book({ openedAt: 0 }))).toBe(1000);
    expect(activityTime(book({ syncedAt: 9000 }))).toBe(9000);
  });

  it('round-trips page-number bookmarks through the sync document shape', () => {
    const remote = bookmarksToRemote([3, 7], 42);
    expect(remote).toEqual([
      { id: '3', page: 3, updatedAt: 42 },
      { id: '7', page: 7, updatedAt: 42 },
    ]);
    expect(remoteToPages(remote)).toEqual([3, 7]);
    // Falls back to parsing the id when `page` is absent.
    expect(remoteToPages([{ id: '9', updatedAt: 1 }])).toEqual([9]);
    expect(remoteToPages([{ id: 'not-a-number', updatedAt: 1 }])).toEqual([]);
  });

  it('round-trips ink marks through the annotations document', () => {
    const marks = new Map<number, unknown[]>([
      [1, [{ x: 0 }, { x: 1 }]],
      [2, []],
    ]);
    const doc = marksToAnnotations(marks);
    expect(doc).toEqual({ marks: { 1: [{ x: 0 }, { x: 1 }] } });
    const back = annotationsToMarks(doc);
    expect([...back.keys()]).toEqual([1]);
    expect(back.get(1)).toEqual([{ x: 0 }, { x: 1 }]);
  });

  it('serializes a book record into the three state documents', () => {
    const marks = new Map<number, unknown[]>([[5, [{ s: 'ink' }]]]);
    const state = bookToState(book(), marks);
    expect(state.settings.look).toEqual({ cloth: 'blue' });
    expect(state.readingState.spread).toBeUndefined();
    expect(state.readingState.bookmarks).toEqual([
      { id: '3', page: 3, updatedAt: 2000 },
      { id: '7', page: 7, updatedAt: 2000 },
    ]);
    expect(state.annotations).toEqual({ marks: { 5: [{ s: 'ink' }] } });
    expect(state.settingsAt).toBe(2000);
    expect(state.readingAt).toBe(2000);
  });

  it('applies a merged state back onto a book record', () => {
    const next = applyState(book(), {
      settings: { look: { cloth: 'red' }, cut: 1, from: 2, turned: true },
      readingState: {
        spread: 12,
        openedAt: 3000,
        bookmarks: [{ id: '4', page: 4, updatedAt: 3000 }],
        flagNames: { '3': 'Chapter one' },
      },
      annotations: {},
    });
    expect(next.look).toEqual({ cloth: 'red' });
    expect(next.cut).toBe(1);
    expect(next.from).toBe(2);
    expect(next.turned).toBe(true);
    expect(next.spread).toBe(12);
    expect(next.openedAt).toBe(3000);
    expect(next.bookmarks).toEqual([4]);
    expect(next.flagNames).toEqual({ '3': 'Chapter one' });
  });

  it('round-trips a typeset map with typed arrays', () => {
    const map = { places: new Float32Array([1.5, 2.5]), lines: [new Float32Array([3, 4])] };
    const json = writeTypesetMap(map);
    const back = readTypesetMap(json) as { places: Float32Array; lines: Float32Array[] };
    expect([...back.places]).toEqual([1.5, 2.5]);
    expect([...back.lines[0]]).toEqual([3, 4]);
  });
});
