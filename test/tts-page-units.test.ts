import { describe, expect, it } from 'vitest';
import {
  buildPageUnit,
  clearPosition,
  loadPosition,
  plainText,
  savePosition,
  splitPageSentences,
  type StorageLike,
} from '@/tts/page-units';

class MemStorage implements StorageLike {
  private map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
}

describe('splitPageSentences', () => {
  it('splits on end terminators but not on newlines', () => {
    // 你 好 。 \n 世 界 ！ 第 三 句
    expect(splitPageSentences('你好。\n世界！第三句')).toEqual([
      { from: 0, to: 3 },
      { from: 4, to: 7 },
      { from: 7, to: 10 },
    ]);
  });

  it('keeps a sentence that wraps lines as one span', () => {
    // 前 半 句 \n 后 半 句 。  下一句
    const spans = splitPageSentences('前半句\n后半句。下一句');
    expect(spans[0]).toEqual({ from: 0, to: 8 });
    expect(spans[1]).toEqual({ from: 8, to: 11 });
  });

  it('returns nothing for whitespace-only text', () => {
    expect(splitPageSentences('  \n\n  ')).toEqual([]);
  });
});

describe('plainText', () => {
  it('joins CJK line breaks without inserting a space', () => {
    expect(plainText('你\n好')).toBe('你好');
  });

  it('collapses ordinary whitespace and trims', () => {
    expect(plainText('  foo bar\nbaz  ')).toBe('foo bar baz');
  });

  it('joins a hyphenated word across a line break', () => {
    expect(plainText('hyphen-\nated')).toBe('hyphenated');
  });
});

describe('buildPageUnit', () => {
  it('maps each sentence to its raw offsets and normalized text', () => {
    // 第 一 句 。 \n 第 二 句 ！
    const unit = buildPageUnit(3, '第一句。\n第二句！');
    expect(unit.page).toBe(3);
    expect(unit.raw).toBe('第一句。\n第二句！');
    expect(unit.sentences).toEqual([
      { index: 0, from: 0, to: 4, text: '第一句。' },
      { index: 1, from: 5, to: 9, text: '第二句！' },
    ]);
  });

  it('yields no sentences for a blank page', () => {
    expect(buildPageUnit(1, '   \n\n  ').sentences).toEqual([]);
  });

  it('keeps the raw string for later slicing', () => {
    const raw = '甲。乙。';
    const unit = buildPageUnit(2, raw);
    expect(unit.sentences[1].from).toBe(2);
    expect(raw.slice(unit.sentences[1].from, unit.sentences[1].to)).toBe('乙。');
  });
});

describe('position persistence', () => {
  it('round-trips a position', () => {
    const storage = new MemStorage();
    savePosition(storage, { book: 'abc', page: 5, sentence: 2 });
    expect(loadPosition(storage, 'abc')).toEqual({ book: 'abc', page: 5, sentence: 2 });
  });

  it('returns null for missing or corrupt data', () => {
    const storage = new MemStorage();
    expect(loadPosition(storage, 'none')).toBeNull();
    storage.setItem('folio.tts.position.abc', 'not json');
    expect(loadPosition(storage, 'abc')).toBeNull();
  });

  it('clears a position', () => {
    const storage = new MemStorage();
    savePosition(storage, { book: 'abc', page: 1, sentence: 0 });
    clearPosition(storage, 'abc');
    expect(loadPosition(storage, 'abc')).toBeNull();
  });
});
