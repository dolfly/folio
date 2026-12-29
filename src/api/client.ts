// A thin HTTP client for the Folio server (DO-784). The web build and the
// MyGo desktop shell share it; only the base URL differs. Inside the shell the
// page cannot reach the server by a same-origin path, so main.go serves the
// server under the `api://` scheme (see proxy.go), and apiBase() picks that
// address; a plain browser uses its own origin's `/api`.

export interface ApiErrorBody {
  error: { code: string; message: string };
}

/** A non-2xx response from the server, carrying its machine code and message. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

export interface User {
  id: string | number;
  username: string;
  createdAt?: string;
}

export interface AuthResult {
  token: string;
  user: User;
}

export interface SettingsResult {
  settings: Record<string, string>;
  updatedAt?: string;
}

export interface Client {
  readonly base: string;
  login(username: string, password: string): Promise<AuthResult>;
  register(username: string, password: string): Promise<AuthResult>;
  me(token: string): Promise<{ user: User }>;
  getSettings(token: string): Promise<SettingsResult>;
  putSettings(token: string, settings: Record<string, string>): Promise<SettingsResult>;
}

export function createClient(base: string, fetchFn: typeof fetch = fetch): Client {
  const url = (path: string) => base.replace(/\/+$/, '') + path;

  async function request<T>(
    method: string,
    path: string,
    opts: { body?: unknown; token?: string } = {},
  ): Promise<T> {
    const headers: Record<string, string> = {};
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    if (opts.token) headers['Authorization'] = `Bearer ${opts.token}`;

    const res = await fetchFn(url(path), {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });

    const data = (await res.json().catch(() => ({}))) as ApiErrorBody | T;
    if (!res.ok) {
      const err = (data as ApiErrorBody).error;
      throw new ApiError(res.status, err?.code ?? 'unknown', err?.message ?? `Request failed (${res.status})`);
    }
    return data as T;
  }

  return {
    base,
    login: (username, password) => request('POST', '/auth/login', { body: { username, password } }),
    register: (username, password) => request('POST', '/auth/register', { body: { username, password } }),
    me: (token) => request('GET', '/me', { token }),
    getSettings: (token) => request('GET', '/settings', { token }),
    putSettings: (token, settings) => request('PUT', '/settings', { body: { settings }, token }),
  };
}

/**
 * The base URL of the Folio server, chosen for where the SPA is running.
 *
 * Inside the MyGo shell the runtime is injected as `window.mygo`; the page is
 * then on a custom scheme (mygo://localhost on macOS/Linux) or on
 * http://mygo.localhost (Windows), and the server is reached through the
 * `api` scheme that proxy.go registered. Outside the shell the web build calls
 * its own origin's `/api` (a reverse proxy or Vite's dev proxy in front of the
 * server), or whatever VITE_API_BASE_URL pins it to.
 */
export function apiBase(): string {
  if (typeof window !== 'undefined') {
    const w = window as unknown as { mygo?: unknown; __mygo?: unknown; location: Location };
    if (w.mygo || w.__mygo) {
      const scheme = w.location.protocol;
      return scheme === 'http:' || scheme === 'https:' ? 'http://api.localhost' : 'api://localhost';
    }
  }
  return import.meta.env?.VITE_API_BASE_URL ?? '/api';
}
