import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { buildVersion, injectVersion, VERSION_PLACEHOLDER } from '../scripts/sw-version.mjs';

/**
 * DO-774 upgrade-path guard. The deployed SPA is served by a cache-first
 * service worker; browsers only install a new worker when `/sw.js` bytes
 * change. The source carries a `__FOLIO_SW_VERSION__` placeholder that the
 * build rewrites with a per-build id (scripts/sw-version.mjs). These tests pin
 * (1) the build-time injection and (2) the worker's install/activate upgrade
 * behaviour, including that install bypasses the browser HTTP cache so it
 * never precaches a stale shell.
 */

const SW_SRC = () =>
  readFileSync(fileURLToPath(new URL('../public/sw.js', import.meta.url)), 'utf8');

interface WaitUntilEvent {
  waitUntil: (p: Promise<unknown>) => void;
}

interface FetchCall {
  url: string;
  cache: string;
}

interface PutCall {
  url: string;
  body: string;
}

/** Load the real public/sw.js with a concrete version in a sandbox, exposing its listeners. */
function loadSw(version: string, existingCaches: string[] = []) {
  const listeners: Record<string, Array<(e: WaitUntilEvent) => void>> = {};
  const opened: string[] = [];
  const deleted: string[] = [];
  const fetchCalls: FetchCall[] = [];
  const putCalls: PutCall[] = [];
  let skipped = false;
  let claimed = false;

  const sandbox = {
    self: {
      addEventListener: (type: string, fn: (e: WaitUntilEvent) => void) => {
        (listeners[type] ??= []).push(fn);
      },
      location: { origin: 'http://localhost:5173' },
      skipWaiting: () => {
        skipped = true;
      },
      clients: {
        claim: () => {
          claimed = true;
        },
      },
    },
    // The shell URLs are relative; the SW resolves them against its own scope
    // with `new Request(url, { cache: 'reload' })`. The mock keeps the URL and
    // surfaces the requested cache mode so the test can assert the bypass.
    // (A plain function so `new Request(...)` works inside the VM sandbox.)
    Request: function (this: unknown, url: string, opts?: { cache?: string }) {
      return { url, cache: opts?.cache ?? 'default' };
    },
    caches: {
      match: () => Promise.resolve(undefined),
      open: (name: string) => {
        opened.push(name);
        return Promise.resolve({
          put: (req: { url: string }, res: { body: string }) => {
            putCalls.push({ url: req.url, body: res.body });
            return Promise.resolve();
          },
        });
      },
      keys: () => Promise.resolve(existingCaches.slice()),
      delete: (name: string) => {
        deleted.push(name);
        return Promise.resolve(true);
      },
    },
    // Model the production condition KO hit: a browser HTTP cache holds a STALE
    // shell, while a `cache: 'reload'` fetch (which bypasses HTTP cache) returns
    // the FRESH shell. install() must use 'reload' so the fresh body is cached.
    fetch: (req: { url: string; cache: string }) => {
      const cacheMode = typeof req === 'string' ? 'default' : (req.cache ?? 'default');
      fetchCalls.push({ url: typeof req === 'string' ? req : req.url, cache: cacheMode });
      const body = cacheMode === 'reload' ? `fresh:${typeof req === 'string' ? req : req.url}` : `stale:${typeof req === 'string' ? req : req.url}`;
      return Promise.resolve({
        ok: true,
        status: 200,
        type: 'basic',
        body,
        clone: function (this: unknown) {
          return this;
        },
      });
    },
    Response: { error: () => ({}) },
    URL,
  };
  vm.createContext(sandbox);
  vm.runInContext(injectVersion(SW_SRC(), version), sandbox);

  const fire = (type: 'install' | 'activate') => {
    let done: Promise<unknown> = Promise.resolve();
    listeners[type]?.[0]?.({ waitUntil: (p: Promise<unknown>) => (done = p) });
    return done;
  };

  return {
    fire,
    opened,
    deleted,
    fetchCalls: () => fetchCalls,
    putCalls: () => putCalls,
    skipped: () => skipped,
    claimed: () => claimed,
  };
}

describe('service worker build version', () => {
  it('source carries the placeholder, never a hardcoded version', () => {
    const src = SW_SRC();
    expect(src).toContain(`const VERSION = '${VERSION_PLACEHOLDER}';`);
    expect(src).not.toMatch(/const VERSION = 'folio-spa-\d'/);
  });

  it('injectVersion replaces the placeholder and rejects a missing one', () => {
    const out = injectVersion(SW_SRC(), 'folio-spa-3');
    expect(out).toContain("const VERSION = 'folio-spa-3';");
    expect(out).not.toContain(VERSION_PLACEHOLDER);
    expect(() => injectVersion('const VERSION = "fixed";', 'folio-spa-3')).toThrow(/placeholder/i);
  });

  it('buildVersion yields a per-build id', () => {
    const v = buildVersion(process.cwd());
    expect(v).toMatch(/^folio-spa-/);
    expect(v.length).toBeGreaterThan('folio-spa-'.length);
  });
});

describe('service worker upgrade path', () => {
  it('install precaches the shell with a network (reload) fetch and skipWaiting', async () => {
    const sw = loadSw('folio-spa-3');
    await sw.fire('install');

    expect(sw.opened).toEqual(['folio-folio-spa-3']);
    expect(sw.skipped()).toBe(true);

    const core = ['./', 'index.html', 'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png'];
    // Every shell URL must be fetched with `cache: 'reload'` — bypassing the
    // browser HTTP cache — so a stale index.html is never precached.
    expect(sw.fetchCalls().map((f) => f.url)).toEqual(core);
    expect(sw.fetchCalls().map((f) => f.cache)).toEqual(core.map(() => 'reload'));
    // And the FRESH body (not the HTTP-cache STALE one) is what gets cached.
    expect(sw.putCalls().map((p) => p.url)).toEqual(core);
    for (const p of sw.putCalls()) {
      expect(p.body).toMatch(/^fresh:/);
    }
  });

  it('does not precache a shell fetched from the HTTP cache (stale)', async () => {
    const sw = loadSw('folio-spa-3');
    await sw.fire('install');
    // The fetch mock returns `stale:` only when cache mode is NOT 'reload'; since
    // install always requests 'reload', no stale body may ever be written.
    for (const p of sw.putCalls()) {
      expect(p.body).not.toMatch(/^stale:/);
    }
  });

  it('activate purges old folio-* caches and claims clients', async () => {
    const sw = loadSw('folio-spa-3', ['folio-folio-spa-2', 'folio-folio-spa-3', 'unrelated']);
    await sw.fire('activate');
    expect(sw.deleted).toEqual(['folio-folio-spa-2']);
    expect(sw.claimed()).toBe(true);
  });
});
