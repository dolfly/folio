import { describe, it, expect } from 'vitest';
import { titleKey, authorName, status, sortBooks, GROUPS, ORDERS } from '@/engine/arrange.js';

describe('titleKey', () => {
  it('strips a leading article', () => {
    expect(titleKey('The Hobbit')).toBe('Hobbit');
    expect(titleKey('A Tale')).toBe('Tale');
    expect(titleKey('An Inquiry')).toBe('Inquiry');
  });
  it('strips leading punctuation', () => {
    expect(titleKey('"Hello')).toBe('Hello');
    expect(titleKey('...And Then')).toBe('And Then');
  });
  it('is safe for empty or missing titles', () => {
    expect(titleKey('')).toBe('');
    expect(titleKey(undefined)).toBe('');
  });
});

describe('authorName', () => {
  it('picks the surname for sorting', () => {
    expect(authorName('Henry David Thoreau')).toMatchObject({ surname: 'Thoreau' });
  });
  it('keeps "Surname, Given" as one author', () => {
    expect(authorName('Thoreau, Henry David')).toMatchObject({ surname: 'Thoreau' });
  });
  it('keeps a particle with the surname for display', () => {
    const n = authorName('Ludwig van Beethoven');
    expect(n?.surname).toBe('Beethoven');
    expect(n?.display).toBe('van Beethoven');
  });
  it('returns null for an empty author', () => {
    expect(authorName('')).toBeNull();
    expect(authorName(undefined)).toBeNull();
  });
});

describe('status', () => {
  it('is "unread" for a book never opened', () => {
    expect(status({})).toBe('unread');
  });
  it('is "finished" when read to within two pages of the end', () => {
    expect(status({ openedAt: 1, pages: 100, spread: 49 })).toBe('finished');
  });
  it('is "reading" in between', () => {
    expect(status({ openedAt: 1, pages: 100, spread: 20 })).toBe('reading');
  });
});

describe('sortBooks', () => {
  const books = [
    { id: 'hobbit', title: 'The Hobbit', author: 'J. R. R. Tolkien', addedAt: 3 },
    { id: 'beowulf', title: 'Beowulf', author: 'Unknown', addedAt: 1 },
    { id: 'zarathustra', title: 'Zarathustra', author: 'Friedrich Nietzsche', addedAt: 2 },
  ];

  it('sorts by title (article-insensitive)', () => {
    expect(sortBooks(books, 'title').map((b) => b.id)).toEqual(['beowulf', 'hobbit', 'zarathustra']);
  });

  it('sorts by author surname', () => {
    expect(sortBooks(books, 'author').map((b) => b.id)).toEqual(['zarathustra', 'hobbit', 'beowulf']);
  });

  it('sorts by added time by default', () => {
    expect(sortBooks(books, 'added').map((b) => b.id)).toEqual(['beowulf', 'zarathustra', 'hobbit']);
  });

  it('honours the reverse flag', () => {
    expect(sortBooks(books, 'added', true).map((b) => b.id)).toEqual(['hobbit', 'zarathustra', 'beowulf']);
  });

  it('does not mutate the input', () => {
    const before = books.map((b) => b.id);
    sortBooks(books, 'title');
    expect(books.map((b) => b.id)).toEqual(before);
  });
});

describe('arrange options', () => {
  it('exposes the documented groups and orders', () => {
    expect(GROUPS.map((g) => g.key)).toContain('none');
    expect(GROUPS.map((g) => g.key)).toContain('shelves');
    expect(ORDERS.map((o) => o.key)).toContain('title');
    expect(ORDERS.map((o) => o.key)).toContain('manual');
  });
});
