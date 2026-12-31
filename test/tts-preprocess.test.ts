import { describe, expect, it } from 'vitest';
import {
  intToChinese,
  transliterate,
  hasEnglish,
  preprocessForMili,
  preprocessForCloud,
} from '@/tts/preprocess';

describe('intToChinese', () => {
  it('reads small numbers', () => {
    expect(intToChinese(0)).toBe('零');
    expect(intToChinese(5)).toBe('五');
    expect(intToChinese(10)).toBe('十');
    expect(intToChinese(12)).toBe('十二');
    expect(intToChinese(42)).toBe('四十二');
  });
  it('reads hundreds and thousands with 零 where needed', () => {
    expect(intToChinese(100)).toBe('一百');
    expect(intToChinese(105)).toBe('一百零五');
    expect(intToChinese(110)).toBe('一百一十');
    expect(intToChinese(1299)).toBe('一千二百九十九');
    expect(intToChinese(1005)).toBe('一千零五');
  });
  it('groups by 万', () => {
    expect(intToChinese(10000)).toBe('一万');
    expect(intToChinese(10001)).toBe('一万零一');
  });
});

describe('preprocessForMili — the three recorded misreads', () => {
  it('reads an amount with a thousands separator (￥1,299.00)', () => {
    const r = preprocessForMili('定价￥1,299.00。');
    expect(r.text).toBe('定价一千二百九十九元。');
  });

  it('reads a year range digit by digit (1998—2002年)', () => {
    const r = preprocessForMili('1998—2002年');
    expect(r.text).toBe('一九九八年至二零零二年');
  });

  it('reads a percent range without dropping the ～ (3.5%～7.8%)', () => {
    const r = preprocessForMili('增长3.5%～7.8%。');
    expect(r.text).toBe('增长百分之三点五到百分之七点八。');
  });

  it('reads a phone number without 幺 (010-12345678)', () => {
    const r = preprocessForMili('电话010-12345678。');
    expect(r.text).toBe('电话零一零，一二三四五六七八。');
  });
});

describe('preprocessForMili — English', () => {
  it('detects English runs', () => {
    expect(hasEnglish('你好 world')).toBe(true);
    expect(hasEnglish('你好')).toBe(false);
  });

  it('transliterates a Latin word instead of spelling it letter by letter', () => {
    expect(transliterate('Web')).toBe('万维网');
    const r = preprocessForMili('打开Web');
    expect(r.hadEnglish).toBe(true);
    expect(r.text).toBe('打开万维网');
    // The rewrite maps back onto the original "Web".
    const at = r.text.indexOf('万');
    expect(r.mapBack(at)).toEqual({ from: 2, to: 5 });
  });
});

describe('preprocessForMili — mapBack', () => {
  it('is the identity over untouched Chinese text', () => {
    const r = preprocessForMili('你好，世界。');
    for (let i = 0; i < r.text.length; i++) {
      expect(r.mapBack(i)).toEqual({ from: i, to: i + 1 });
    }
  });

  it('maps a rewritten number back to its whole original range', () => {
    const r = preprocessForMili('共1,299元。');
    // 1,299 is rewritten to 一千二百九十九 (from "共" +1).
    expect(r.text).toBe('共一千二百九十九元。');
    const idx = r.text.indexOf('一');
    expect(r.mapBack(idx)).toEqual({ from: 1, to: 7 }); // "1,299元"
  });
});

describe('preprocessForCloud', () => {
  it('keeps English as-is for edge-tts but normalizes numbers', () => {
    const r = preprocessForCloud('Read 3.5% of the Web.');
    expect(r.hadEnglish).toBe(true);
    expect(r.text).toBe('Read 百分之三点五 of the Web.');
  });
});
