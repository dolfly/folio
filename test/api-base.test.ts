import { afterEach, describe, expect, it } from 'vitest';
import { apiBase } from '@/api/client';

/**
 * apiBase() picks the server base for where the SPA runs: a plain browser uses
 * its own origin's /api, and the MyGo shell uses the app's folio:// scheme's
 * /api subtree (folio://localhost/api, or http://folio.localhost/api on the
 * Windows loopback-HTTP form). These tests pin that contract so the desktop
 * and web builds never drift apart.
 */

const W = globalThis as unknown as { window?: unknown };

function shellWindow(protocol: string, host: string) {
  return { mygo: {}, location: { protocol, host } };
}

afterEach(() => {
  delete W.window;
});

describe('apiBase', () => {
  it('uses the own-origin /api in a plain browser (no mygo runtime)', () => {
    W.window = { location: { protocol: 'http:', host: 'localhost:5173' } };
    expect(apiBase()).toBe('/api');
  });

  it('serves the API at folio://localhost/api on a custom-scheme shell', () => {
    W.window = shellWindow('folio:', 'localhost');
    expect(apiBase()).toBe('folio://localhost/api');
  });

  it('serves the API at http://folio.localhost/api on the loopback-HTTP shell (Windows)', () => {
    W.window = shellWindow('http:', 'folio.localhost');
    expect(apiBase()).toBe('http://folio.localhost/api');
  });

  it('detects the shell through the __mygo runtime name too', () => {
    W.window = { __mygo: {}, location: { protocol: 'folio:', host: 'localhost' } };
    expect(apiBase()).toBe('folio://localhost/api');
  });
});
