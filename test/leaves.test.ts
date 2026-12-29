import { describe, it, expect } from 'vitest';
import {
  fromOf,
  realPage,
  firstInside,
  leavesOf,
  onRight,
  spreadOf,
  pagesAt,
  pageOf,
  readTo,
  startOf,
  pagesFor,
  fromFor,
  moved,
  relay,
} from '@/engine/leaves.js';

describe('fromOf', () => {
  it('defaults to 1', () => {
    expect(fromOf({})).toBe(1);
    expect(fromOf({ from: 3 })).toBe(3);
  });
});

describe('realPage', () => {
  it('is the identity for a normal book', () => {
    expect(realPage({}, 7)).toBe(7);
  });
  it('mirrors pages for a turned (right-to-left) book', () => {
    expect(realPage({ turned: 100 }, 1)).toBe(100);
    expect(realPage({ turned: 100 }, 100)).toBe(1);
  });
});

describe('firstInside', () => {
  it('is 1 when the cover is not a page inside, 2 otherwise', () => {
    expect(firstInside(1)).toBe(1);
    expect(firstInside(2)).toBe(2);
    expect(firstInside(3)).toBe(2);
  });
});

describe('leavesOf', () => {
  it('counts the leaves a book needs', () => {
    expect(leavesOf(1, 1)).toBe(1);
    expect(leavesOf(2, 1)).toBe(1);
    expect(leavesOf(100, 1)).toBe(50);
    expect(leavesOf(100, 3)).toBe(49);
  });
  it('never returns fewer than one leaf', () => {
    expect(leavesOf(0, 1)).toBe(1);
  });
});

describe('onRight', () => {
  it('places the first page on the right', () => {
    expect(onRight(1, 1)).toBe(true);
    expect(onRight(1, 2)).toBe(false);
    expect(onRight(1, 3)).toBe(true);
  });
});

describe('spreadOf', () => {
  it('counts leaves to the left of a page', () => {
    expect(spreadOf(1, 1)).toBe(0);
    expect(spreadOf(1, 2)).toBe(1);
    expect(spreadOf(1, 3)).toBe(1);
  });
});

describe('pagesAt / pageOf', () => {
  it('returns the two pages open at a spread', () => {
    expect(pagesAt(1, 100, 0)).toEqual({ left: null, right: 1 });
    expect(pagesAt(1, 100, 1)).toEqual({ left: 2, right: 3 });
  });
  it('pageOf names the left-hand page', () => {
    expect(pageOf(1, 100, 0)).toBe(1);
    expect(pageOf(1, 100, 1)).toBe(2);
    expect(pageOf(1, 100, 100)).toBe(100); // clamped to the last page
  });
});

describe('readTo', () => {
  it('is 0 for a book not begun', () => {
    expect(readTo({})).toBe(0);
    expect(readTo({ spread: 0 })).toBe(0);
  });
  it('reports the last page seen in a left-to-right book', () => {
    expect(readTo({ spread: 1, pages: 100 })).toBe(2);
    expect(readTo({ spread: 5, pages: 100 })).toBe(10);
  });
  it('counts from the other end for a right-to-left book', () => {
    // 100 pages, rtl: page 1 here is the file's last page.
    expect(readTo({ rtl: true, spread: null, pages: 100 })).toBe(0);
    expect(readTo({ rtl: true, spread: 50, pages: 100 })).toBe(0); // at the back: not begun
    expect(readTo({ rtl: true, spread: 0, pages: 100 })).toBe(100); // reached the very front
  });
});

describe('startOf', () => {
  it('opens a normal book at the first leaf', () => {
    expect(startOf({ pages: 100 })).toBe(0);
  });
  it('opens a right-to-left book at the back', () => {
    expect(startOf({ rtl: true, pages: 100 })).toBe(50);
  });
  it('opens a turned book at its first spread', () => {
    expect(startOf({ turned: 100, pages: 100 })).toBe(50);
  });
});

describe('pagesFor', () => {
  it('is the page count for a normal book', () => {
    expect(pagesFor({ pages: 100 })).toBe(100);
  });
  it('uses the turn count for a turned book', () => {
    expect(pagesFor({ turned: 90, pages: 100 })).toBe(90);
  });
});

describe('fromFor', () => {
  it('is 1 for a plain book', () => {
    expect(fromFor({ pages: 10 })).toBe(1);
  });
  it('skips a picture cover printed outside', () => {
    expect(fromFor({ pages: 10, look: { coverMode: 'image' }, cut: 3 })).toBe(3);
  });
});

describe('moved / relay', () => {
  it('recounts a spread for a new first page', () => {
    expect(moved(5, 1, 3)).toBe(4);
  });
  it('relay is a no-op when the from page is unchanged', () => {
    const meta = { from: 1, spread: 3 };
    expect(relay(meta, 1)).toBe(false);
  });
  it('relay moves bookmarks with the pages', () => {
    const meta = { from: 1, spread: 3, bookmarks: [2, 4] };
    expect(relay(meta, 3)).toBe(true);
    expect(meta.from).toBe(3);
    expect(meta.bookmarks).toEqual([1, 3]);
  });
});
