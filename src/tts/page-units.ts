// Page-local read-aloud units.
//
// The old read-aloud path flattened the whole book (`joinPages` + `splitSentences`)
// into one global string and highlighted from that. Reading now starts at the
// visible page/spread, so we split one page's raw text into sentence units whose
// `from`/`to` are UTF-16 offsets *into that page's raw string* (the same string
// `BookText.words(page).str` hands us, and the same offsets `boxes()` expects).
//
// `plainText` is a local mirror of `src/engine/text.js#plain`: it keeps this
// module pure (no engine/three/pdfjs imports) so it can be unit-tested in Node,
// and it is only used for the *text sent to the synthesizer* — the highlight
// offsets always come from the raw spans, so any future drift between the two
// can only affect pronunciation, never where the wash is drawn.

/** A half-open [from, to) range of UTF-16 code units in a page's raw text. */
export interface Span {
  from: number;
  to: number;
}

export interface PageSentenceUnit {
  /** Index of this sentence within its page's units. */
  index: number;
  /** Raw-page offsets (into `BookText.words(page).str`). */
  from: number;
  to: number;
  /** The normalized text handed to the synthesizer. */
  text: string;
}

export interface PageUnit {
  /** 1-based page number. */
  page: number;
  /** The page's raw text (`BookText.words(page).str`); sentence offsets index into it. */
  raw: string;
  sentences: PageSentenceUnit[];
}

/** Terminators that end a sentence, matching src/tts/split.ts (minus newlines). */
const END = new Set(['。', '！', '？', '!', '?', '；', ';', '…', '.']);

/**
 * Break a page's raw text into sentence spans. Unlike the whole-book splitter we
 * deliberately do NOT split on newlines: a page's line breaks are an artifact of
 * layout, and a sentence that wraps lines must stay one unit so its highlight is
 * one contiguous wash.
 */
export function splitPageSentences(raw: string): Span[] {
  const out: Span[] = [];
  let start = -1;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (start < 0 && !/\s/.test(c)) start = i;
    if (start >= 0 && END.has(c)) {
      out.push({ from: start, to: i + 1 });
      start = -1;
    }
  }
  if (start >= 0) out.push({ from: start, to: raw.length });
  return out;
}

const LONG = /([\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff\uff00-\uff60]) *\n *(?=[\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff\uff00-\uff60])/g;

/** Normalize raw page text for speech (mirror of src/engine/text.js#plain). */
export function plainText(s: string): string {
  return s
    .replace(/(\p{L})[-\u2010\u00ad¬]\n(?=\p{Ll})/gu, '$1')
    .replace(/\u00ad\n/g, '')
    .replace(/[\u00ad\u2060]/g, '')
    .replace(LONG, '$1')
    .replace(/\s*\n\s*/g, ' ')
    .replace(/ {2,}/g, ' ')
    .trim();
}

/** Build a page's sentence units from its raw text; blank pages yield none. */
export function buildPageUnit(page: number, raw: string): PageUnit {
  const sentences = splitPageSentences(raw)
    .map((s, index) => ({
      index,
      from: s.from,
      to: s.to,
      text: plainText(raw.slice(s.from, s.to)),
    }))
    .filter((s) => s.text.length > 0);
  return { page, raw, sentences };
}

// ------------------------------------------------------------------ persistence

export interface ReadPosition {
  book: string;
  /** 1-based page number. */
  page: number;
  /** Index of the sentence within the page's units. */
  sentence: number;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export function positionKey(bookId: string): string {
  return `folio.tts.position.${bookId}`;
}

export function savePosition(storage: StorageLike, pos: ReadPosition): void {
  try {
    storage.setItem(positionKey(pos.book), JSON.stringify(pos));
  } catch {
    // Storage can be full or blocked (private mode); reading just won't resume.
  }
}

export function loadPosition(storage: StorageLike, bookId: string): ReadPosition | null {
  try {
    const raw = storage.getItem(positionKey(bookId));
    if (!raw) return null;
    const p = JSON.parse(raw) as Partial<ReadPosition>;
    if (typeof p.book !== 'string' || typeof p.page !== 'number' || typeof p.sentence !== 'number') return null;
    return { book: p.book, page: p.page, sentence: p.sentence };
  } catch {
    return null;
  }
}

export function clearPosition(storage: StorageLike, bookId: string): void {
  try {
    storage.removeItem(positionKey(bookId));
  } catch {
    // best effort
  }
}
