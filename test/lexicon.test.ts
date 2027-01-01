// DO-891: the dictionary (lexicon) port. These are the pure primitives the
// dictionary search is built on — word folding (how "L'Étranger" becomes
// "l etranger" before it is compared), Greek form handling (grave→acute,
// elision apostrophes, keyboard transliteration of "logos"/"psyche"), and the
// near-match distance that lets a misspelt word find its entry. They carry no
// DOM, PDF.js or IndexedDB dependency, so they can be pinned here in Node.
import { describe, it, expect } from 'vitest';
import { bareOf, formOf, isGreek, typed } from '@/engine/dict/greek.js';
import { apart, differ, fold, slips } from '@/engine/find/words.js';

describe('isGreek', () => {
  it('recognises the Greek and polytonic ranges', () => {
    expect(isGreek('λόγος')).toBe(true);
    expect(isGreek('μῆνιν')).toBe(true);
    expect(isGreek('Μῆνιν ἄειδε')).toBe(true);
    expect(isGreek('logos')).toBe(false);
    expect(isGreek('Straße')).toBe(false);
  });
});

describe('formOf', () => {
  it('lowercases and keeps the single accent', () => {
    expect(formOf('ΛΌΓΟΣ')).toBe('λόγος');
  });
  it('turns a grave accent into an acute', () => {
    expect(formOf('πατὴρ')).toBe('πατήρ');
  });
  it('keeps an elision apostrophe as the curly one', () => {
    expect(formOf("δ'")).toBe('δ’');
  });
  it('drops bracketed and stray punctuation from the edges', () => {
    expect(formOf('(λόγος)†')).toBe('λόγος');
  });
});

describe('bareOf', () => {
  it('returns letters alone, marks gone, final sigma unmarked', () => {
    expect(bareOf('λόγος')).toBe('λογοσ');
  });
});

describe('typed (Latin → Greek keyboard transliteration)', () => {
  it('spells "logos" in Greek letters', () => {
    expect(typed('logos')).toContain('λογοσ');
  });
  it('spells "anthropos" in Greek letters (including the th digraph)', () => {
    expect(typed('anthropos')).toContain('ανθρωποσ');
  });
});

describe('fold (find/words.js)', () => {
  it('strips accents and apostrophes from an accented word', () => {
    expect(fold("L'Étranger")).toBe('l etranger');
  });
  it('normalises Greek to lower case with final sigma unmarked', () => {
    expect(fold('ΛΌΓΟΣ')).toBe('λογοσ');
  });
  it('unfolds ß, æ, œ, ø, þ and ð to their plain letters', () => {
    expect(fold('Straße Æsir Œuvre øl þing ða')).toBe('strasse aesir oeuvre ol thing da');
  });
});

describe('apart / differ / slips', () => {
  it('measures one insertion', () => {
    expect(apart('cat', 'cats', 3)).toBe(1);
  });
  it('measures a full substitution', () => {
    expect(apart('cat', 'dog', 3)).toBe(3);
  });
  it('caps the distance above `most`', () => {
    expect(apart('cat', 'dog', 1)).toBe(2);
  });
  it('counts differing bits', () => {
    expect(differ(0b101, 0b011)).toBe(2);
  });
  it('forgives more slips as a word grows', () => {
    expect(slips('cat')).toBe(0);
    expect(slips('abcdef')).toBe(1);
    expect(slips('abcdefgh')).toBe(2);
  });
});
