// DO-891 (TO): independent cross-validation of the upstream dictionary /
// full-text search port (PR #43), written from the acceptance criteria, not
// from the developer's own tests. Complements test/lexicon.test.ts with what
// the card asks for and that file does not cover:
//
//   - dictionary entry parsing (dict/entries.js: binary word list -> Entries)
//   - spelling/folding rules for non-Greek scripts (dict/spell.js)
//   - multi-page folding (dict/folded.js: hyphen and CJK line joins)
//   - search worker message boundary, empty/abnormal input
//     (dict/search.js page side + dict/search-worker.js worker side)
//   - catalogue worker message boundary (find/worker.js)
//   - catalogue.js facade compatibility (old exports kept, asked())
//
// The workers run as real modules against stubbed `postMessage`/`onmessage`
// globals, so the exact wire protocol is pinned, not a re-implementation.
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { formOf as greekFormOf, isGreek, typed } from '@/engine/dict/greek.js';
import * as spell from '@/engine/dict/spell.js';
import { apart, differ, inOrder, letters, volumeOf } from '@/engine/find/words.js';
import { foldAll } from '@/engine/dict/folded.js';
import { Entries } from '@/engine/dict/entries.js';

// -------------------------------------------------------------------------- shared doubles

/** A Worker that records what is posted to it; the test drives onmessage by hand. */
class FakeWorker {
  static instances: FakeWorker[] = [];
  messages: unknown[] = [];
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onerror: ((e: { preventDefault: () => void; message?: string }) => void) | null = null;
  terminated = false;
  constructor(
    public url: unknown,
    public opts: unknown,
  ) {
    FakeWorker.instances.push(this);
  }
  postMessage(m: unknown) {
    this.messages.push(m);
  }
  terminate() {
    this.terminated = true;
  }
}

vi.mock('@/engine/dict/library.js', () => ({
  part: vi.fn(),
  partHere: vi.fn(),
  keepPart: vi.fn(),
}));
import * as library from '@/engine/dict/library.js';
const lib = vi.mocked(library);

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

beforeEach(() => {
  FakeWorker.instances = [];
  vi.stubGlobal('Worker', FakeWorker);
  lib.part.mockReset();
  lib.partHere.mockReset();
  lib.keepPart.mockReset();
});

// -------------------------------------------------------------------------- 1. Latin -> Greek keyboard (typed): edges the dev tests skip

describe('typed() edge cases (dict/greek.js)', () => {
  it('returns only Greek-letter candidates, pinning the upstream final-vowel quirk', () => {
    // Upstream (js/dict/greek.js, unchanged by the port): a word-final e/o is
    // looked up as if it were a two-letter digraph, so "psyche" comes out as
    // the single candidate "ψυχεη" — the PR description calls this out as
    // faithful upstream behaviour, not a bug to fix.
    const all = typed('psyche');
    expect(all).toEqual(['ψυχεη']);
    for (const c of all) expect(c).toMatch(/^[α-ω]+$/);
    // mid-word the ambiguity still branches (e → ε/η)
    expect(typed('logos')).toContain('λογοσ');
  });
  it('returns [] for an empty query and skips characters it cannot map', () => {
    expect(typed('')).toEqual([]);
    expect(typed('h1o')).toEqual(['οω']); // h = breathing (unwritten), digits ignored; final o takes the digraph path (see above)
  });
  it('maps ê/ô to η/ω and lowercases capitals', () => {
    expect(typed('hêméra')).toContain('ημερα');
    expect(typed('LÔGOS')).toEqual(typed('lôgos'));
  });
  it('caps the candidate explosion at 256', () => {
    const all = typed('eeeeeeeeee'); // 2^10 without a cap
    expect(all.length).toBe(256);
  });
});

describe('greek formOf/bareOf edges', () => {
  it('reduces pure punctuation to the empty string', () => {
    expect(greekFormOf('—†')).toBe('');
  });
  it('keeps at most one accent', () => {
    const x = greekFormOf('λόγώσ');
    expect([...x].filter((c) => /[άέήίόύώΐΰϊϋ]/.test(c)).length).toBeLessThanOrEqual(1);
  });
  it('isGreek is false for empty and true for polytonic-only', () => {
    expect(isGreek('')).toBe(false);
    expect(isGreek('ἄ')).toBe(true);
  });
});

// -------------------------------------------------------------------------- 2. dict/spell.js (any script): uncovered by dev tests

describe('spell.js formOf/bareOf', () => {
  it('normalises apostrophes, case, zero-width and soft hyphens', () => {
    // Upstream keeps a word-final closing-quote apostrophe (only a ’ that
    // follows whitespace is stripped) — pinned as ported, not a port change.
    expect(spell.formOf(" 'L’Homme' ")).toBe('l’homme’');
    expect(spell.formOf('​Wo­rd')).toBe('word');
  });
  it('bareOf strips accents, Semitic vowel signs, spaces and folds special letters', () => {
    expect(spell.bareOf('café Æsop')).toBe('cafeaesop'); // letters alone: no spaces
    expect(spell.bareOf('الْكِتَاب')).toBe('الکتاب'); // vowel signs gone, ك → ک per the upstream table
    expect(spell.bareOf('Ёлка')).toBe('елка');
  });
  it('inner() peels Finnish endings only for fi', () => {
    expect(spell.inner('fi', 'talossani')).toContain('talossa');
    expect(spell.inner('fi', 'talon')).toContain('talo');
    expect(spell.inner('en', 'houses')).toEqual([]);
    expect(spell.inner('fi', 'a')).toEqual([]); // too short to peel
  });
});

// -------------------------------------------------------------------------- 3. find/words.js extras: transposition, order, roman volumes

describe('find/words.js beyond the dev tests', () => {
  it('apart() counts a swap of two neighbours as one slip (Damerau)', () => {
    expect(apart('ab', 'ba', 3)).toBe(1);
    expect(apart('kitten', 'sitting', 3)).toBe(3);
    expect(apart('', '', 3)).toBe(0);
    expect(apart('abc', '', 1)).toBe(2); // length gap already above `most`
  });
  it('letters()/differ() agree with apart() on disjoint alphabets', () => {
    expect(differ(letters('abc'), letters('abd'))).toBe(2);
    expect(differ(letters('aaa'), letters('a'))).toBe(0);
  });
  it('inOrder drops the article and numbers volumes in arabic', () => {
    expect(inOrder('the iliad')).toBe('iliad');
    expect(inOrder('les miserables tome ix')).toBe('miserables tome 9');
    expect(volumeOf('aeneid volume ix')).toBe('9');
    expect(volumeOf('werke band 3 teil 2')).toBe('3.2');
    expect(volumeOf('plain title')).toBe('');
  });
});

// -------------------------------------------------------------------------- 4. dict/folded.js: foldAll page packing

describe('foldAll (dict/folded.js)', () => {
  it('joins pages with \\n and reports each page offset', () => {
    const { all, from } = foldAll(['hello world', 'foo bar']);
    expect(all).toBe('hello world\nfoo bar\n');
    expect(from).toEqual([0, 12]);
  });
  it('joins a word broken at a hyphen line end', () => {
    expect(foldAll(['some-\nthing']).all).toBe('something\n');
  });
  it('joins CJK lines without a space', () => {
    expect(foldAll(['中\n文']).all).toBe('中文\n');
  });
  it('collapses runs of blanks and survives empty pages', () => {
    expect(foldAll(['a  b', ''])).toEqual({ all: 'a b\n\n', from: [0, 4] });
  });
  it('handles astral characters without corrupting offsets', () => {
    const { all, from } = foldAll(['a😀b', 'x']);
    expect(all).toBe('a😀b\nx\n');
    expect(from).toEqual([0, 5]);
  });
});

// -------------------------------------------------------------------------- 5. dict/entries.js: entry parsing from the packed word list

/** The wire format the Entries constructor reads (see dict/entries.js): one
 * record per word — prefix byte, varint form count, that many form varints,
 * then page (u16), spot (u8: column<<7 | line), size (u8). */
function packWords(records: Array<{ page: number; spot: number }>) {
  const b: number[] = [];
  for (const r of records) b.push(0, 0, r.page & 255, r.page >> 8, r.spot, 99);
  return new Uint8Array(b);
}

function makeEntries() {
  const head = {
    words: 4,
    blocks: [0],
    vols: [{ from: 0, pages: 3, lead: 1 }],
    opens: [] as number[],
    x: [0.1, 0.35, 0.02],
    top: 0.1,
    line: 0.01,
    open: 0,
    spell: 'grc',
  };
  const words = [
    { word: 'alpha', bare: 'alfa' },
    { word: 'beta', bare: 'beta' },
    { word: 'gamma', bare: 'gama' },
    { word: 'delta', bare: 'delta' },
  ];
  const b = packWords([
    { page: 0, spot: 0 }, // alpha, col 0 line 0
    { page: 0, spot: 1 }, // beta, col 0 line 1
    { page: 1, spot: 0 }, // gamma, col 0 line 0
    { page: 1, spot: (1 << 7) | 2 }, // delta, col 1 line 2
  ]);
  const finder = { b, wordAt: 0, head, get: (k: number) => words[k], bareOf: (s: string) => s.toLowerCase() };
  return new Entries(finder as never);
}

describe('Entries (dict/entries.js)', () => {
  it('lists the entries that begin on a page, in column/line order', () => {
    const e = makeEntries();
    expect([...e.on(0)]).toEqual([0, 1]);
    expect([...e.on(1)]).toEqual([2, 3]);
  });
  it('before() is the last entry of the pages before, -1 at the start', () => {
    const e = makeEntries();
    expect(e.before(0)).toBe(-1);
    expect(e.before(1)).toBe(1);
    expect(e.before(2)).toBe(3);
  });
  it('parts() cuts a page text at its entry beginnings', () => {
    const e = makeEntries();
    const lines = ['Preface', 'alpha first entry', 'continuation words', 'beta second entry'];
    let at = 0;
    const ls = lines.map((t, i) => {
      const l = { a: at, b: at + t.length, base: [0.05, 0.11, 0.12, 0.13][i], x0: [0.3, 0.19, 0.22, 0.19][i], x1: [0.4, 0.5, 0.5, 0.5][i] };
      at += t.length + 1;
      return l;
    });
    const str = lines.join('\n');
    const parts = e.parts(0, { n: 2, str, lines: ls } as never);
    expect(parts).toEqual([0, -1, str.indexOf('alpha'), 0, str.indexOf('beta'), 1]);
  });
  it('parts() of a front page yields its heading, not an entry', () => {
    const e = makeEntries();
    const page = {
      n: 1,
      str: 'xii\nPreface 1925\nrest',
      lines: [
        { a: 0, b: 3, base: 0.1, x0: 0.1, x1: 0.2 },
        { a: 4, b: 17, base: 0.2, x0: 0.1, x1: 0.3 },
        { a: 18, b: 22, base: 0.3, x0: 0.1, x1: 0.2 },
      ],
    };
    expect(e.parts(0, page as never)).toEqual([0, 'Preface 1925']);
  });
  it('parts() of an entry page with no lines degrades to an empty cut', () => {
    const e = makeEntries();
    expect(e.parts(0, { n: 2, str: '', lines: [] } as never)).toEqual([]);
  });
});

// -------------------------------------------------------------------------- 6. dict/search.js (page side): worker message boundary

describe('Searcher (dict/search.js) message boundary', () => {
  const dict = { id: 'lsj', v: 1 };
  const head = { vols: [{ from: 0, pages: 100, lead: 2 }] };

  async function make() {
    const { Searcher } = await import('@/engine/dict/search.js');
    const tell = vi.fn();
    const fail = vi.fn();
    return { s: new Searcher(dict, head, tell, fail), tell, fail, w: FakeWorker.instances[0] };
  }

  it('look() posts {turn, dict, vols, q, at, most} and a stale turn is ignored', async () => {
    const { s, tell, w } = await make();
    const one = s.look('logos', { vol: 0, n: 5 });
    expect(w.messages[0]).toMatchObject({ turn: 1, dict: { id: 'lsj', v: 1 }, q: 'logos', at: { vol: 0, n: 5 }, most: 10000 });
    s.look('mythos', { vol: 0, n: 1 }); // supersedes: turn 2
    s.heard({ turn: 1, hits: [{ vol: 0, n: 9 }], done: 1, more: false } as never);
    expect(tell).not.toHaveBeenCalled();
    expect(one.hits).toEqual([]); // the abandoned search is never told
  });

  it('merges piece-local batches in book order, even across the wrap, and counts those before the start', async () => {
    // The worker walks from the open page to the end, then wraps to page 1 —
    // so the batch with the first pages arrives LAST. Each batch is one piece
    // (one volume, consecutive pages); the merge must keep book order anyway.
    const { s } = await make();
    const cur = s.look('logos', { vol: 0, n: 2 });
    s.heard({ turn: 1, hits: [{ vol: 0, n: 3, a: 0, b: 1 }], done: 0.5, more: false } as never);
    s.heard({ turn: 1, hits: [{ vol: 1, n: 2, a: 0, b: 1 }], done: 0.8, more: false } as never);
    s.heard({ turn: 1, hits: [{ vol: 0, n: 1, a: 0, b: 1 }], done: 1, more: false } as never); // the wrap
    expect(cur.hits.map((h: { vol: number; n: number }) => [h.vol, h.n])).toEqual([
      [0, 1],
      [0, 3],
      [1, 2],
    ]);
    expect(cur.before).toBe(1); // only {0,1} stands before the starting page
    expect(cur.over).toBe(true);
  });

  it('a worker error ends the search and reports through fail()', async () => {
    const { s, fail } = await make();
    const cur = s.look('logos', { vol: 0, n: 1 });
    s.heard({ turn: 1, error: 'boom' } as never);
    expect(cur.over).toBe(true);
    expect(fail).toHaveBeenCalledWith(expect.objectContaining({ message: 'boom' }));
  });

  it('{want} fetches the volume and posts it back; failure posts file:null and fails (except AbortError)', async () => {
    const { s, fail, w } = await make();
    const cur = s.look('logos', { vol: 0, n: 1 });
    const blob = new Blob(['vol']);
    lib.part.mockResolvedValueOnce(blob as never);
    s.heard({ want: 0 } as never);
    await tick();
    expect(lib.part).toHaveBeenCalledWith(dict, 1);
    expect(w.messages.at(-1)).toEqual({ vol: 0, file: blob });

    lib.part.mockRejectedValueOnce(new Error('offline'));
    s.heard({ want: 0 } as never);
    await tick();
    expect(w.messages.at(-1)).toEqual({ vol: 0, file: null });
    expect((cur as { lacks?: boolean }).lacks).toBe(true);
    expect(fail).toHaveBeenCalledTimes(1);

    const abort = Object.assign(new Error('aborted'), { name: 'AbortError' });
    lib.part.mockRejectedValueOnce(abort);
    s.heard({ want: 0 } as never);
    await tick();
    expect(fail).toHaveBeenCalledTimes(1); // not reported again
  });

  it('stop() posts a bare {turn} and late results are dropped; leave() terminates', async () => {
    const { s, tell, w } = await make();
    s.look('logos', { vol: 0, n: 1 });
    s.stop();
    expect(w.messages.at(-1)).toEqual({ turn: 2 });
    s.heard({ turn: 2, hits: [{ vol: 0, n: 1 }], done: 1, more: false } as never);
    expect(tell).not.toHaveBeenCalled();
    s.leave();
    expect(w.terminated).toBe(true);
  });
});

// -------------------------------------------------------------------------- 7. dict/search-worker.js (worker side): protocol, empty/abnormal input

describe('dict search-worker protocol', () => {
  let posted: unknown[];
  let drive: (data: unknown) => void;

  beforeEach(async () => {
    posted = [];
    vi.resetModules();
    vi.stubGlobal('postMessage', (m: unknown) => posted.push(m));
    (globalThis as Record<string, unknown>).onmessage = null;
    await import('@/engine/dict/search-worker.js');
    drive = (data) => (globalThis as unknown as Record<string, (e: { data: unknown }) => void>).onmessage({ data });
  });

  it('a bare {turn} only supersedes; nothing is posted', () => {
    drive({ turn: 1 });
    expect(posted).toEqual([]);
  });

  it('an empty query is a stop (nothing posted); a punctuation-only one answers {hits: [], done: 1}', async () => {
    // Protocol: a falsy q never reaches the search loop — the page side uses
    // it to mean "search no more" (Searcher.stop posts a bare {turn}).
    const msg = { turn: 1, dict: { id: 'd', v: 1 }, vols: [{ from: 0, pages: 10, lead: 0 }], q: '', at: { vol: 0, n: 1 }, most: 5 };
    drive(msg);
    await tick();
    expect(posted).toEqual([]);
    expect(lib.partHere).not.toHaveBeenCalled();

    drive({ ...msg, turn: 2, q: '  "  ' }); // truthy, but folds to nothing
    await tick();
    expect(posted).toEqual([{ turn: 2, hits: [], done: 1 }]);
    expect(lib.partHere).not.toHaveBeenCalled(); // still no volume touched
  });

  it('a volume that is not on the device is asked for ({want}); file:null ends the search with no hits', async () => {
    lib.partHere.mockResolvedValue(null as never);
    drive({ turn: 1, dict: { id: 'd', v: 1 }, vols: [{ from: 0, pages: 3, lead: 0 }], q: 'logos', at: { vol: 0, n: 1 }, most: 5 });
    await vi.waitFor(() => expect(posted).toContainEqual({ want: 0 }));
    drive({ vol: 0, file: null });
    await vi.waitFor(() => expect(posted).toContainEqual(expect.objectContaining({ turn: 1, hits: [], done: 1 })));
    expect(posted.some((m) => (m as { error?: string }).error)).toBe(false);
  });

  it('a storage failure inside the search is reported as {turn, error}', async () => {
    lib.partHere.mockRejectedValue(new Error('idb broken'));
    drive({ turn: 1, dict: { id: 'd', v: 1 }, vols: [{ from: 0, pages: 3, lead: 0 }], q: 'logos', at: { vol: 0, n: 1 }, most: 5 });
    await vi.waitFor(() => expect(posted.some((m) => typeof (m as { error?: string }).error === 'string')).toBe(true));
    const err = posted.find((m) => (m as { error?: string }).error) as { turn: number; error: string };
    expect(err.turn).toBe(1);
    expect(err.error).toContain('idb broken');
  });
});

// -------------------------------------------------------------------------- 8. find/worker.js (catalogue worker): protocol, partial failure, empty query

const TSV = {
  standard: 'Pride and Prejudice\tAusten, Jane\ten\tJane-Austen_Pride-and-Prejudice\t\n',
  gutenberg: 'The Iliad\tHomer\ten\t1342\t\nLes Misérables\tHugo, Victor\tfr\t135\t\n',
  idealism: 'Wissenschaft der Logik\tHegel\tde\thegel dtabf/GW21\t\n',
  perseus: 'Ab Urbe Condita\tLivy\tla\tlphi/phi0914.phi001\t\n',
  greeklibrary: 'Odyssey\tHomer\tgrc\ttlg0012/tlg002\t\n',
  eulogikon: 'Histories\tHerodotus\tgrc\therodotus\t\n',
};

function stubCatalogueFetch(lists: Record<string, string>, aboutOk = true) {
  vi.stubGlobal('fetch', async (url: unknown) => {
    const u = String(url);
    let m = /assets\/catalogue\/(\w+)\.txt/.exec(u);
    if (m) return lists[m[1]] !== undefined ? new Response(lists[m[1]], { status: 200 }) : new Response('', { status: 404 });
    m = /assets\/about\/(\w+)\.txt/.exec(u);
    if (m) return aboutOk ? new Response('x\ty\tz\n', { status: 200 }) : new Response('', { status: 404 });
    throw new Error(`unexpected fetch ${u}`);
  });
}

describe('catalogue find/worker protocol', () => {
  let posted: unknown[];
  let drive: (data: unknown) => void;

  beforeEach(async () => {
    posted = [];
    vi.resetModules();
    vi.stubGlobal('self', globalThis);
    vi.stubGlobal('postMessage', (m: unknown) => posted.push(m));
  });

  async function boot() {
    await import('@/engine/find/worker.js');
    drive = (data) => ((globalThis as Record<string, unknown>).self as { onmessage: (e: { data: unknown }) => void }).onmessage({ data });
  }

  it('find returns matches from whichever lists answered (partial lists tolerated)', async () => {
    stubCatalogueFetch({ gutenberg: TSV.gutenberg, standard: TSV.standard }); // the rest 404
    await boot();
    drive({ id: 1, ask: 'find', q: { text: 'iliad', mine: ['en'], flat: true } });
    await vi.waitFor(() => expect(posted.some((m) => (m as { id?: number }).id === 1)).toBe(true));
    const res = posted.find((m) => (m as { id?: number }).id === 1) as { total: number; rows: Array<{ title: string }>; lost?: boolean };
    expect(res.lost).toBeUndefined();
    expect(res.total).toBeGreaterThanOrEqual(1);
    expect(res.rows.map((r) => r.title)).toContain('The Iliad');
  });

  it('subjects/periods arriving later are announced with {news: "told"}', async () => {
    stubCatalogueFetch({ gutenberg: TSV.gutenberg }, true);
    await boot();
    drive({ id: 1, ask: 'find', q: { text: 'iliad', mine: [], flat: true } });
    await vi.waitFor(() => expect(posted).toContainEqual({ news: 'told' }));
  });

  it('an empty query is a valid empty result, not a failure', async () => {
    stubCatalogueFetch(TSV);
    await boot();
    drive({ id: 7, ask: 'find', q: { text: '', mine: [], flat: true } });
    await vi.waitFor(() => expect(posted.some((m) => (m as { id?: number }).id === 7)).toBe(true));
    const res = posted.find((m) => (m as { id?: number }).id === 7) as { total: number; rows: unknown[]; lost?: boolean };
    expect(res.lost).toBeUndefined();
    expect(res.total).toBe(0);
    expect(res.rows).toEqual([]);
  });

  it('all lists missing answers {lost: true} and recovers on the next query', async () => {
    stubCatalogueFetch({}); // everything 404
    await boot();
    drive({ id: 3, ask: 'find', q: { text: 'iliad', mine: [], flat: true } });
    await vi.waitFor(() => expect(posted.some((m) => (m as { id?: number }).id === 3)).toBe(true));
    expect(posted.find((m) => (m as { id?: number }).id === 3)).toMatchObject({ id: 3, lost: true, total: 0, rows: [] });

    stubCatalogueFetch(TSV); // network back: the worker must not stay broken
    drive({ id: 4, ask: 'find', q: { text: 'iliad', mine: [], flat: true } });
    await vi.waitFor(() => expect(posted.some((m) => (m as { id?: number }).id === 4)).toBe(true));
    expect(posted.find((m) => (m as { id?: number }).id === 4)).not.toMatchObject({ lost: true });
  });

  it('ask:"list" maps pasted lines to their best rows', async () => {
    stubCatalogueFetch(TSV);
    await boot();
    drive({ id: 9, ask: 'list', lines: ['The Iliad by Homer'], q: { mine: [] } });
    await vi.waitFor(() => expect(posted.some((m) => (m as { id?: number }).id === 9)).toBe(true));
    const res = posted.find((m) => (m as { id?: number }).id === 9) as { lines: Array<{ line: string; total: number }> };
    expect(res.lines[0].line).toBe('The Iliad by Homer');
    expect(res.lines[0].total).toBeGreaterThanOrEqual(1);
  });
});

// -------------------------------------------------------------------------- 9. catalogue.js facade: what the app imports still holds

describe('catalogue.js facade compatibility', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('keeps every pre-port export and adds the new ones', async () => {
    const C = await import('@/engine/catalogue.js');
    // pre-port surface (what ui-catalogue.js and main.js already used)
    for (const k of ['LIBRARIES', 'search', 'forget', 'searchArchive', 'searchWiki', 'fetchRow', 'sourceOf']) {
      expect(C, k).toHaveProperty(k);
    }
    // added by the port
    for (const k of ['asked', 'warm', 'whenTold', 'ERAS', 'SUBJECTS']) {
      expect(C, k).toHaveProperty(k);
    }
    expect(C.LIBRARIES.map((l) => l.key)).toEqual(['gutenberg', 'archive', 'standard', 'wikisource', 'idealism', 'perseus', 'greeklibrary', 'eulogikon']);
  });

  it('asked() drops numbers and links, keeps the words worth asking', async () => {
    const { asked } = await import('@/engine/catalogue.js');
    expect(asked('')).toBe('');
    expect(asked('  #1342 ')).toBe('');
    expect(asked('https://standardebooks.org/ebooks/jane-austen/emma')).toBe('');
    expect(asked('iliad')).toBe('iliad');
    const q = asked('author:Homer "war" -odyssey');
    expect(q.toLowerCase()).toContain('homer');
    expect(q).toContain('war');
    expect(q.toLowerCase()).not.toContain('odyssey');
  });

  it('search() talks to the find worker as before: promise in, result out; told is separate', async () => {
    const C = await import('@/engine/catalogue.js');
    const told = vi.fn();
    C.whenTold(told);
    const p = C.search({ text: 'iliad' });
    expect(p).toBeInstanceOf(Promise);
    const w = FakeWorker.instances[0];
    expect(w.messages[0]).toMatchObject({ id: 1, ask: 'find', q: { mine: navigator.languages.map((l) => l.slice(0, 2)), text: 'iliad' } });
    w.onmessage?.({ data: { news: 'told' } });
    expect(told).toHaveBeenCalledTimes(1); // … and no pending search resolved by it
    const payload = { id: 1, total: 1, rows: [{ title: 'The Iliad' }], groups: [] };
    w.onmessage?.({ data: payload });
    await expect(p).resolves.toEqual(payload);
  });

  it('forget() terminates the worker and the next search builds a fresh one', async () => {
    const C = await import('@/engine/catalogue.js');
    void C.search({ text: 'a' });
    const first = FakeWorker.instances[0];
    C.forget();
    expect(first.terminated).toBe(true);
    void C.search({ text: 'b' });
    expect(FakeWorker.instances.length).toBe(2);
    expect(FakeWorker.instances[1]).not.toBe(first);
  });
});
