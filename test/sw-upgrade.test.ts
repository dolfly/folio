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
 * behaviour so a stale cache cannot keep serving an old bundle.
 */

const SW_SRC = () =>
  readFileSync(fileURLToPath(new URL('../public/sw.js', import.meta.url)), 'utf8');

interface WaitUntilEvent {
  waitUntil: (p: Promise<unknown>) => void;
}

/** Load the real public/sw.js with a concrete version in a sandbox, exposing its listeners. */
function loadSw(version: string, existingCaches: string[] = []) {
  const listeners: Record<string, Array<(e: WaitUntilEvent) => void>> = {};
  const opened: string[] = [];
  const deleted: string[] = [];
  let precache: string[] | null = null;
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
    caches: {
      match: () => Promise.resolve(undefined),
      open: (name: string) => {
        opened.push(name);
        return Promise.resolve({
          addAll: (list: string[]) => {
            precache = list;
            return Promise.resolve();
          },
          put: () => Promise.resolve(),
        });
      },
      keys: () => Promise.resolve(existingCaches.slice()),
      delete: (name: string) => {
        deleted.push(name);
        return Promise.resolve(true);
      },
    },
    fetch: () => Promise.resolve({ ok: true, type: 'basic', clone: () => ({}) }),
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
    precache: () => precache,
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
  it('install precaches the shell and skipWaiting', async () => {
    const sw = loadSw('folio-spa-3');
    await sw.fire('install');
    expect(sw.opened).toEqual(['folio-folio-spa-3']);
    expect(sw.precache()).toEqual([
      './',
      'index.html',
      'manifest.webmanifest',
      'icons/icon-192.png',
      'icons/icon-512.png',
    ]);
    expect(sw.skipped()).toBe(true);
  });

  it('activate purges old folio-* caches and claims clients', async () => {
    const sw = loadSw('folio-spa-3', ['folio-folio-spa-2', 'folio-folio-spa-3', 'unrelated']);
    await sw.fire('activate');
    expect(sw.deleted).toEqual(['folio-folio-spa-2']);
    expect(sw.claimed()).toBe(true);
  });
});
