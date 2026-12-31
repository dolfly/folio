// Text preprocessing before it reaches a speech engine. mili-tts reads every
// Latin letter by its name and has known misreads for numbers, amounts, year
// and percent ranges (see server/docs/tts-design.md and the DO-849 spec), so
// the local path normalizes those patterns into Chinese words and transliterates
// English runs. The cloud path (edge-tts) reads English and numbers natively and
// only needs the amount/year/percent fixes.
//
// Preprocessing runs as a left-to-right scanner that emits segments, each either
// a passthrough of the original text or a rewrite (a normalized number or a
// transliterated word). The segments give us a mapBack() so the engine's UTF-16
// spans — which index into the *rewritten* text — can be placed back onto the
// original text the reader actually shows.

export interface Segment {
  /** Start of this piece in the original text (UTF-16). */
  from: number;
  /** End (exclusive) in the original text. */
  to: number;
  /** The text fed to the engine for this original range. */
  out: string;
}

export interface PreprocessResult {
  /** The normalized text to hand to the engine. */
  text: string;
  /** True when Latin letters were found (transliterated on the local path). */
  hadEnglish: boolean;
  /** Human-readable notes about what changed, for a hover or a log. */
  notes: string[];
  /** The segment list that built `text` (also drives mapBack). */
  segments: Segment[];
  /** Maps an engine-text UTF-16 offset back to a range in the original text. */
  mapBack(index: number): { from: number; to: number } | null;
}

const DIGITS = '零一二三四五六七八九';

function digitName(c: string): string {
  return DIGITS[c.charCodeAt(0) - 48] ?? c;
}

function strip(s: string): number {
  return Number(s.replace(/,/g, ''));
}

/** 0..9999 → Chinese, with the leading 一 before 十 dropped (10 → 十). */
function fourDigits(n: number): string {
  if (n === 0) return '零';
  const q = [Math.floor(n / 1000) % 10, Math.floor(n / 100) % 10, Math.floor(n / 10) % 10, n % 10];
  const units = ['千', '百', '十', ''];
  let s = '';
  let zero = false;
  for (let i = 0; i < 4; i++) {
    const d = q[i];
    if (d === 0) {
      zero = s !== '';
      continue;
    }
    if (zero) {
      s += '零';
      zero = false;
    }
    s += DIGITS[d] + units[i];
  }
  return s.startsWith('一十') ? s.slice(1) : s;
}

/** 0..99999999 → Chinese, grouped by 万 and 亿. */
export function intToChinese(n: number): string {
  if (!Number.isInteger(n) || n < 0) return String(n);
  if (n === 0) return '零';
  const groups: number[] = [];
  for (let x = n; x > 0; x = Math.floor(x / 10000)) groups.push(x % 10000);
  const units = ['', '万', '亿'];
  let s = '';
  for (let i = groups.length - 1; i >= 0; i--) {
    const g = groups[i];
    if (g === 0) continue;
    if (s !== '' && g < 1000) s += '零';
    s += fourDigits(g) + units[i];
  }
  return s;
}

/** "35" → "三五", reading a decimal fraction digit by digit. */
function fraction(dec: string): string {
  return [...dec].map(digitName).join('');
}

/** A year reads digit by digit: 1998 → 一九九八年. */
function year(ys: string): string {
  return [...ys].map(digitName).join('') + '年';
}

function decimal(n: string): string {
  const [ip, fp] = n.split('.');
  return fp ? `${intToChinese(strip(ip))}点${fraction(fp)}` : intToChinese(strip(ip));
}

function percentRange(a: string, b: string): string {
  return `百分之${decimal(a)}到百分之${decimal(b)}`;
}

// A handful of everyday Latin words are read as words, not spelled; everything
// else is transliterated below. Kept small and honest — the robust path for
// English-heavy books is the cloud fallback (edge-tts reads English natively).
const WORDS: Record<string, string> = {
  web: '万维网', pdf: '皮迪艾夫', wifi: '无线网络', ok: '好的', ai: '人工智能',
  usa: '美国', app: '应用', ios: '苹果系统', http: '网页协议', url: '网址',
  e: '电子', phone: '电话', email: '电子邮件', ict: '信息技术',
};

const DIGRAPHS: Record<string, string> = {
  th: '斯', sh: '什', ch: '奇', ph: '夫', wh: '乌', ng: '恩', ee: '伊', oo: '乌',
  ai: '艾', ea: '伊', ou: '奥', oi: '奥', au: '奥', ey: '埃', ay: '艾', oa: '奥',
};
const LETTERS: Record<string, string> = {
  a: '阿', b: '布', c: '克', d: '德', e: '厄', f: '夫', g: '格', h: '赫', i: '伊',
  j: '吉', k: '克', l: '尔', m: '姆', n: '恩', o: '奥', p: '普', q: '克', r: '尔',
  s: '斯', t: '特', u: '乌', v: '维', w: '乌', x: '克斯', y: '伊', z: '兹',
};

/** Best-effort transliteration of one Latin word into Chinese syllables. */
export function transliterate(word: string): string {
  const lower = word.toLowerCase();
  if (WORDS[lower]) return WORDS[lower];
  let s = '';
  for (let i = 0; i < word.length; ) {
    const pair = word.slice(i, i + 2).toLowerCase();
    if (DIGRAPHS[pair]) {
      s += DIGRAPHS[pair];
      i += 2;
    } else {
      s += LETTERS[word[i].toLowerCase()] ?? word[i];
      i += 1;
    }
  }
  return s;
}

/** Does the text contain Latin letters (English words)? */
export function hasEnglish(text: string): boolean {
  return /[A-Za-z]/.test(text);
}

/** Every Latin run in `text`, in order, with its UTF-16 span. */
export function englishRuns(text: string): Array<{ from: number; to: number; word: string }> {
  return [...text.matchAll(/[A-Za-z]+/g)].map((m) => ({ from: m.index!, to: m.index! + m[0].length, word: m[0] }));
}

// ---------------------------------------------------------------- patterns

interface Pattern {
  re: RegExp;
  replace: (m: string, ...groups: string[]) => string;
}

// Ordered most-specific first; the scanner keeps the earliest, longest match on
// overlap, which is what makes `1998—2002年` win over the bare `1998`/`2002`.
const NUMBER_PATTERNS: Pattern[] = [
  { re: /[￥¥$]\s*[0-9][0-9,]*(?:\.[0-9]+)?\s*元?/g, replace: (m) => `${intToChinese(strip(m.replace(/[￥¥$]|\s|元/g, '')))}元` },
  { re: /([0-9]+(?:\.[0-9]+)?)\s*%\s*(?:～|~|—|-|到|至)\s*([0-9]+(?:\.[0-9]+)?)\s*%/g, replace: (_m, ...g) => percentRange(g[0], g[1]) },
  { re: /[0-9]+(?:\.[0-9]+)?\s*%/g, replace: (m) => `百分之${decimal(m.replace(/%|\s/g, ''))}` },
  { re: /([0-9]{4})\s*(?:—|～|~|-|到|至)\s*([0-9]{4})\s*年/g, replace: (_m, ...g) => `${year(g[0])}至${year(g[1])}` },
  { re: /[0-9]{4}\s*年/g, replace: (m) => year(m.replace(/年|\s/g, '')) },
  { re: /[0-9][0-9,]*(?:\.[0-9]+)?\s*元/g, replace: (m) => `${intToChinese(strip(m.replace(/元|\s/g, '')))}元` },
  { re: /[0-9]{2,4}-[0-9]{3,8}(?:-[0-9]{3,4})?/g, replace: (m) => m.split('-').map((g) => [...g].map(digitName).join('')).join('，') },
  { re: /[0-9]{1,3}(?:,[0-9]{3})+/g, replace: (m) => intToChinese(strip(m)) },
  { re: /[0-9]+\.[0-9]+/g, replace: (m) => decimal(m) },
  { re: /[0-9]+/g, replace: (m) => intToChinese(strip(m)) },
];

interface Match {
  from: number;
  to: number;
  out: string;
  english: boolean;
}

/** Collect every normalized-number and English match, resolving overlaps. */
function scan(text: string, forMili: boolean): Match[] {
  const matches: Match[] = [];
  const push = (from: number, to: number, out: string, english: boolean) => {
    if (to > from) matches.push({ from, to, out, english });
  };
  for (const p of NUMBER_PATTERNS) {
    p.re.lastIndex = 0;
    for (const m of text.matchAll(p.re)) {
      const groups = [...m];
      push(m.index!, m.index! + m[0].length, p.replace(m[0], ...groups.slice(1)), false);
    }
  }
  if (forMili) {
    for (const r of englishRuns(text)) push(r.from, r.to, transliterate(r.word), true);
  }
  // Sort by position, then length (longest first) so the first match at a given
  // position wins; then drop any match that overlaps an earlier kept one.
  matches.sort((a, b) => a.from - b.from || b.to - b.from - (a.to - a.from));
  const kept: Match[] = [];
  let last = 0;
  for (const m of matches) {
    if (m.from < last) continue;
    kept.push(m);
    last = m.to;
  }
  return kept;
}

function build(text: string, forMili: boolean): PreprocessResult {
  const matches = scan(text, forMili);
  const segments: Segment[] = [];
  const notes: string[] = [];
  let at = 0;
  for (const m of matches) {
    if (m.from > at) segments.push({ from: at, to: m.from, out: text.slice(at, m.from) });
    segments.push({ from: m.from, to: m.to, out: m.out });
    at = m.to;
  }
  if (at < text.length) segments.push({ from: at, to: text.length, out: text.slice(at) });
  const hadEnglish = hasEnglish(text);
  if (forMili && hadEnglish) notes.push('英文已音译（云端兜底可原生朗读英文）');
  if (matches.some((m) => !m.english)) notes.push('数字/金额/年份/百分比已按中文读法改写');

  const outText = segments.map((s) => s.out).join('');
  const mapBack = (index: number): { from: number; to: number } | null => {
    if (index < 0 || index >= outText.length) return null;
    let pos = 0;
    for (const seg of segments) {
      const next = pos + seg.out.length;
      if (index < next) {
        const offset = index - pos;
        // Passthrough segments map one engine char to one original char; a
        // rewrite maps its whole engine text back onto the original range.
        return seg.out === text.slice(seg.from, seg.to)
          ? { from: seg.from + offset, to: seg.from + offset + 1 }
          : { from: seg.from, to: seg.to };
      }
      pos = next;
    }
    return null;
  };

  return { text: outText, hadEnglish, notes, segments, mapBack };
}

/** The local (mili) path: normalize numbers and amounts, transliterate English. */
export function preprocessForMili(text: string): PreprocessResult {
  return build(text, true);
}

/** The cloud path: edge-tts reads English and numbers natively. */
export function preprocessForCloud(text: string): PreprocessResult {
  return build(text, false);
}
