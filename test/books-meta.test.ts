import { describe, expect, it } from 'vitest';
import { bookMetaError, downloadFilename, formatBytes, MAX_META_LEN, trimMeta } from '@/api/books';

describe('trimMeta', () => {
  it('trims leading/trailing whitespace', () => {
    expect(trimMeta('  Alice  ')).toBe('Alice');
    expect(trimMeta('')).toBe('');
  });
});

describe('bookMetaError', () => {
  it('accepts empty and short values', () => {
    expect(bookMetaError('')).toBeNull();
    expect(bookMetaError('Alice')).toBeNull();
  });

  it('rejects values over the server bound', () => {
    expect(bookMetaError('x'.repeat(MAX_META_LEN))).toBeNull();
    expect(bookMetaError('x'.repeat(MAX_META_LEN + 1))).toMatch(/at most 2000/);
  });

  it('measures after trimming', () => {
    expect(bookMetaError(`  ${'x'.repeat(MAX_META_LEN)}  `)).toBeNull();
  });
});

describe('formatBytes', () => {
  it('formats byte, KB, and MB sizes', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(1023)).toBe('1023 B');
    expect(formatBytes(1024)).toBe('1.0 KB');
    expect(formatBytes(12.3 * 1024 * 1024)).toBe('12.3 MB');
    expect(formatBytes(2.5 * 1024 * 1024 * 1024)).toBe('2.5 GB');
  });

  it('clamps non-finite and negative input to zero', () => {
    expect(formatBytes(-1)).toBe('0 B');
    expect(formatBytes(Number.NaN)).toBe('0 B');
    expect(formatBytes(Number.POSITIVE_INFINITY)).toBe('0 B');
  });
});

describe('downloadFilename', () => {
  it('uses the book filename or a neutral fallback', () => {
    expect(downloadFilename({ filename: 'a.pdf' })).toBe('a.pdf');
    expect(downloadFilename({ filename: '   ' })).toBe('book');
    expect(downloadFilename({})).toBe('book');
  });
});
