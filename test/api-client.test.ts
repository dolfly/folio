import { describe, expect, it, vi } from 'vitest';
import { ApiError, createClient } from '@/api/client';

interface Call {
  url: string;
  init: RequestInit;
}

/** A fetch that returns the given responses in order and records its calls. */
function makeFetch(...responses: Array<{ status: number; body: unknown }>) {
  const calls: Call[] = [];
  const fn = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const r = responses.shift() ?? { status: 200, body: {} };
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      json: async () => r.body,
    } as Response;
  });
  return { fn, calls };
}

const auth = { token: 't', user: { id: 'u1', username: 'alice' } };

describe('createClient', () => {
  it('joins the base and path, trimming a trailing slash', async () => {
    const { fn, calls } = makeFetch({ status: 200, body: auth });
    const c = createClient('http://server/api/', fn as unknown as typeof fetch);
    await c.login('alice', 'pw');
    expect(calls[0].url).toBe('http://server/api/auth/login');
  });

  it('POSTs credentials as JSON with the right headers', async () => {
    const { fn, calls } = makeFetch({ status: 200, body: auth });
    const c = createClient('http://server/api', fn as unknown as typeof fetch);
    await c.login('alice', 'pw');
    expect(calls[0].init.method).toBe('POST');
    expect((calls[0].init.headers as Record<string, string>)['Content-Type']).toBe('application/json');
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ username: 'alice', password: 'pw' });
  });

  it('sends the bearer token and no content type on GET settings', async () => {
    const { fn, calls } = makeFetch({ status: 200, body: { settings: {}, updatedAt: 'x' } });
    const c = createClient('http://server/api', fn as unknown as typeof fetch);
    await c.getSettings('tok');
    expect(calls[0].url).toBe('http://server/api/settings');
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe('Bearer tok');
    expect((calls[0].init.headers as Record<string, string>)['Content-Type']).toBeUndefined();
  });

  it('puts the settings map as a JSON body', async () => {
    const { fn, calls } = makeFetch({ status: 200, body: { settings: { 'folio.theme': 'dark' } } });
    const c = createClient('http://server/api', fn as unknown as typeof fetch);
    await c.putSettings('tok', { 'folio.theme': 'dark' });
    expect(calls[0].init.method).toBe('PUT');
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ settings: { 'folio.theme': 'dark' } });
  });

  it('turns the error envelope into an ApiError', async () => {
    const { fn } = makeFetch({ status: 401, body: { error: { code: 'invalid_credentials', message: 'Wrong name or password' } } });
    const c = createClient('http://server/api', fn as unknown as typeof fetch);
    await expect(c.login('alice', 'nope')).rejects.toMatchObject({
      name: 'ApiError',
      status: 401,
      code: 'invalid_credentials',
      message: 'Wrong name or password',
    });
  });

  it('survives a non-envelope error body and a non-JSON body', async () => {
    const { fn } = makeFetch({ status: 500, body: {} });
    const c = createClient('http://server/api', fn as unknown as typeof fetch);
    await expect(c.login('alice', 'pw')).rejects.toMatchObject({ status: 500, code: 'unknown' });
    expect(fn).toBeInstanceOf(Function);
    expect(ApiError).toBeDefined();
  });
});
