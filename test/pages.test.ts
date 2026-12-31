import { describe, it, expect, vi, afterEach } from 'vitest';
import { Pages } from '@/engine/pages.js';

// A minimal Pages instance whose requestPage can be exercised without the 3D reader:
// the page-render path is the only thing under test, so the heavy render pipeline is mocked.
// (The engine is plain JS and its fields are assigned dynamically, so the test declares its
// own narrow view of the instance rather than importing engine internals.)
type PageRec = { tex: null; h: number; pending: number; fails?: number };

interface MinimalPages {
  d: { from: number; pages: number };
  pages: Map<number, PageRec>;
  doc: object;
  visit: object;
  texH: number;
  renderPage: (n: number, priority: number, height: number, opts?: object) => Promise<unknown>;
  requestPage: (n: number, priority?: number, height?: number, behind?: boolean) => void;
}

const makePages = (): MinimalPages => {
  const p = new Pages() as unknown as MinimalPages;
  p.d = { from: 1, pages: 10 };
  p.pages = new Map();
  p.doc = {}; // truthy: a document is open
  p.visit = {};
  p.texH = 1000;
  return p;
};

// Flush the microtask queue so a rejected renderPage's .catch handler has run.
const tick = async () => {
  for (let i = 0; i < 4; i++) await Promise.resolve();
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Pages.requestPage rejection handling', () => {
  it("treats a 'cancelled' rejection as a quiet no-op: no warn, no failure count", async () => {
    const p = makePages();
    p.renderPage = vi.fn(() => Promise.reject(new Error('cancelled')));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    p.requestPage(3);
    await tick();

    expect(warn).not.toHaveBeenCalled();
    expect(p.pages.get(3)!.fails).toBeUndefined();
    expect(p.renderPage).toHaveBeenCalledTimes(1);
  });

  it("keeps the 'stale' exemption: no warn, no failure count", async () => {
    const p = makePages();
    p.renderPage = vi.fn(() => Promise.reject(new Error('stale')));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    p.requestPage(3);
    await tick();

    expect(warn).not.toHaveBeenCalled();
    expect(p.pages.get(3)!.fails).toBeUndefined();
  });

  it('warns and counts a real failure, then schedules a 400ms×fails retry', async () => {
    const p = makePages();
    p.renderPage = vi.fn(() => Promise.reject(new Error('decode failed')));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const setT = vi.spyOn(globalThis, 'setTimeout');

    p.requestPage(3);
    await tick();

    expect(warn).toHaveBeenCalledWith('page', 3, expect.any(Error));
    expect(p.pages.get(3)!.fails).toBe(1);
    expect(setT).toHaveBeenCalledWith(expect.any(Function), 400);
  });

  it('suppresses the warning and retry once fails exceeds 4', async () => {
    const p = makePages();
    p.pages.set(3, { tex: null, h: 0, pending: 0, fails: 5 });
    p.renderPage = vi.fn(() => Promise.reject(new Error('decode failed')));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const setT = vi.spyOn(globalThis, 'setTimeout');

    p.requestPage(3);
    await tick();

    expect(warn).not.toHaveBeenCalled();
    expect(p.pages.get(3)!.fails).toBe(6);
    expect(setT).not.toHaveBeenCalled();
  });
});
