import { afterEach, describe, expect, it } from 'vitest';
import { apiBase } from '@/api/client';

/**
 * TO tests (DO-792): apiBase() detects the MyGo shell by the injected
 * runtime (window.mygo / window.__mygo), not by the page's scheme — so the
 * API base must be identical whether the page sits on the unified folio://
 * scheme (post-DO-792 shell) or the legacy mygo:// scheme (pre-DO-792 shell
 * still in the wild during rollout). Pinning this keeps a stale desktop
 * shell talking to folio://api/ instead of breaking against a scheme name
 * the API was never registered under.
 */

const W = globalThis as unknown as { window?: unknown };

function shellWindow(protocol: string, host: string) {
  return { mygo: {}, location: { protocol, host } };
}

afterEach(() => {
  delete W.window;
});

describe('apiBase (scheme robustness, DO-792)', () => {
  it('keeps folio://localhost/api for a legacy mygo-scheme shell page', () => {
    W.window = shellWindow('mygo:', 'localhost');
    expect(apiBase()).toBe('folio://localhost/api');
  });

  it('keeps folio://localhost/api for the unified folio-scheme shell page', () => {
    W.window = shellWindow('folio:', 'localhost');
    expect(apiBase()).toBe('folio://localhost/api');
  });

  it('keeps http://folio.localhost/api for a legacy Windows mygo host', () => {
    W.window = shellWindow('http:', 'mygo.localhost');
    expect(apiBase()).toBe('http://folio.localhost/api');
  });

  it('keeps http://folio.localhost/api for the unified Windows folio host', () => {
    W.window = shellWindow('http:', 'folio.localhost');
    expect(apiBase()).toBe('http://folio.localhost/api');
  });

  it('resolves identically via the __mygo runtime name on either scheme', () => {
    W.window = { __mygo: {}, location: { protocol: 'mygo:', host: 'localhost' } };
    const legacy = apiBase();
    W.window = { __mygo: {}, location: { protocol: 'folio:', host: 'localhost' } };
    expect(apiBase()).toBe(legacy);
  });
});
