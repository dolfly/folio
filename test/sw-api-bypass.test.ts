import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

/**
 * Regression guard for the service worker (DO-788): the SW's cache-first fetch
 * handler must never answer `/api/*` from Cache Storage, or the bookshelf reads
 * back a stale (empty/foreign) list after a reload — the exact bug TO caught in
 * rd_test. We load the real public/sw.js in a minimal sandbox and fire fake
 * fetch events at it, so the test exercises the shipped file, not a copy.
 */

interface FetchEvent {
  request: { method: string; url: string };
  respondWith: (p: unknown) => void;
}

const SW_SRC = () =>
  readFileSync(fileURLToPath(new URL('../public/sw.js', import.meta.url)), 'utf8');

function loadSwListeners() {
  const listeners: Record<string, Array<(e: never) => void>> = {};
  const sandbox = {
    self: {
      addEventListener: (type: string, fn: (e: never) => void) => {
        (listeners[type] ??= []).push(fn);
      },
      location: { origin: 'http://localhost:5173' },
      skipWaiting: () => {},
      clients: { claim: () => {} },
    },
    caches: {
      match: () => Promise.resolve(undefined),
      open: () => Promise.resolve({ addAll: () => Promise.resolve(), put: () => Promise.resolve() }),
      keys: () => Promise.resolve([]),
      delete: () => Promise.resolve(true),
    },
    fetch: () => Promise.resolve({ ok: true, type: 'basic', clone: () => ({}) }),
    Response: { error: () => ({}) },
    URL,
  };
  vm.createContext(sandbox);
  vm.runInContext(SW_SRC(), sandbox);
  return listeners as unknown as { fetch?: Array<(e: FetchEvent) => void> };
}

function dispatch(listeners: ReturnType<typeof loadSwListeners>, url: string, method = 'GET') {
  let responded = false;
  const handler = listeners.fetch?.[0];
  handler?.({
    request: { method, url },
    respondWith: () => {
      responded = true;
    },
  });
  return responded;
}

describe('service worker /api bypass', () => {
  it('does not answer same-origin /api GETs from the cache', () => {
    expect(dispatch(loadSwListeners(), 'http://localhost:5173/api/books')).toBe(false);
  });

  it('bypasses /api/settings and /api/books/:id/content too', () => {
    const listeners = loadSwListeners();
    expect(dispatch(listeners, 'http://localhost:5173/api/settings')).toBe(false);
    expect(dispatch(listeners, 'http://localhost:5173/api/books/7/content')).toBe(false);
  });

  it('still serves non-API assets cache-first', () => {
    expect(dispatch(loadSwListeners(), 'http://localhost:5173/assets/app.js')).toBe(true);
  });

  it('leaves non-GET requests alone', () => {
    expect(dispatch(loadSwListeners(), 'http://localhost:5173/api/auth/login', 'POST')).toBe(false);
  });

  it('leaves cross-origin requests alone', () => {
    expect(dispatch(loadSwListeners(), 'http://other.example/api/books')).toBe(false);
  });

  it('carries a build-time version placeholder, not a hardcoded version', () => {
    const src = SW_SRC();
    expect(src).toContain("const VERSION = '__FOLIO_SW_VERSION__';");
    expect(src).not.toMatch(/const VERSION = 'folio-spa-\d'/);
  });
});
