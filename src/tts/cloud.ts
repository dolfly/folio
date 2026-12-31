// The cloud TTS client (DO-848 contract). The local mili engine runs entirely
// on this device; the cloud is only a fallback, used per sentence when the user
// has switched it on — the server replies which engine produced each sentence
// (source) and whether it fell back from VoxCPM to edge-tts (degraded), so the
// reader can show exactly what left the device.

import { ApiError, apiBase } from '@/api/client';

export const MAX_SYNC_CHARS = 200;

export type CloudSource = 'voxcpm' | 'edgetts';

export interface CloudSentence {
  /** The sentence text, as the server split it. */
  text: string;
  source: CloudSource;
  degraded: boolean;
  /** Audio MIME type, e.g. "audio/wav" or "audio/mpeg". */
  format: string;
  /** Raw encoded audio bytes. */
  audioBytes: Uint8Array;
}

interface SyncResponse {
  audio: string;
  format: string;
  source: string;
  degraded: boolean;
}

interface JobResponse {
  job: {
    id: string;
    status: 'pending' | 'running' | 'done' | 'failed';
    degraded: boolean;
    error?: { code: string; message: string };
    sentences?: Array<{
      index: number;
      text: string;
      source: string;
      degraded: boolean;
      format: string;
      audio: string;
    }>;
  };
}

export function base64ToBytes(b64: string): Uint8Array {
  const bin = typeof atob === 'function' ? atob(b64) : Buffer.from(b64, 'base64').toString('binary');
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/** Split long text into ≤ `max` pieces, keeping the delimiter (，、。；) at the
 *  end of the previous piece so a cloud sentence never starts on a comma/句号
 *  and reads an extra leading pause. */
export function chunkForSync(text: string, max: number = MAX_SYNC_CHARS): string[] {
  if (text.length <= max) return [text];
  const out: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = -1;
    for (const d of ['，', '、', '。', '；']) {
      const i = rest.lastIndexOf(d, max - 1);
      if (i > cut) cut = i;
    }
    if (cut < Math.floor(max / 2)) {
      // No punctuation in the back half: hard-cap at `max`.
      out.push(rest.slice(0, max));
      rest = rest.slice(max);
    } else {
      out.push(rest.slice(0, cut + 1));
      rest = rest.slice(cut + 1);
    }
  }
  if (rest) out.push(rest);
  return out;
}

async function parse<T>(res: Response): Promise<T> {
  const data = (await res.json().catch(() => ({}))) as { error?: { code: string; message: string } } | T;
  if (!res.ok) {
    const err = (data as { error?: { code: string; message: string } }).error;
    throw new ApiError(res.status, err?.code ?? 'unknown', err?.message ?? `Request failed (${res.status})`);
  }
  return data as T;
}

export class CloudTTSEngine {
  private base: string;
  private token: string | null;
  private fetchFn: typeof fetch;
  private pollMs: number;

  constructor(opts: { base?: string; token?: string | null; fetchFn?: typeof fetch; pollMs?: number } = {}) {
    this.base = opts.base ?? apiBase();
    this.token = opts.token ?? null;
    this.fetchFn = opts.fetchFn ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
    this.pollMs = opts.pollMs ?? 400;
  }

  /** The token can change (sign-in/out); the orchestrator keeps it fresh. */
  setToken(token: string | null) {
    this.token = token;
  }

  private headers(): Record<string, string> {
    return this.token ? { Authorization: `Bearer ${this.token}` } : {};
  }

  private url(path: string): string {
    return this.base.replace(/\/+$/, '') + path;
  }

  /**
   * Synchronous synthesis of one short sentence (≤ MAX_SYNC_CHARS). The sync
   * tier is only ever edge-tts, so `source` is "edgetts" and `degraded` records
   * whether the fixed VoxCPM → edge-tts order actually degraded.
   */
  async synthesize(text: string, allowFallback: boolean): Promise<CloudSentence> {
    const res = await this.fetchFn(this.url('/tts/synthesize'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...this.headers() },
      body: JSON.stringify({ text, allowCloudFallback: allowFallback }),
    });
    const data = await parse<SyncResponse>(res);
    return {
      text,
      source: data.source as CloudSource,
      degraded: data.degraded,
      format: data.format,
      audioBytes: base64ToBytes(data.audio),
    };
  }

  /** Submit a long-text job; returns its id for polling. */
  async submitJob(text: string, allowFallback: boolean): Promise<string> {
    const res = await this.fetchFn(this.url('/tts/jobs'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...this.headers() },
      body: JSON.stringify({ text, allowCloudFallback: allowFallback }),
    });
    const data = await parse<{ job: { id: string } }>(res);
    return data.job.id;
  }

  /** Poll a job until it finishes; returns its sentences in order. */
  async waitForJob(id: string): Promise<CloudSentence[]> {
    for (;;) {
      const res = await this.fetchFn(this.url(`/tts/jobs/${encodeURIComponent(id)}`), {
        method: 'GET',
        headers: this.headers(),
      });
      const data = await parse<JobResponse>(res);
      const job = data.job;
      if (job.status === 'done') {
        return (job.sentences ?? []).map((s) => ({
          text: s.text,
          source: s.source as CloudSource,
          degraded: s.degraded,
          format: s.format,
          audioBytes: base64ToBytes(s.audio),
        }));
      }
      if (job.status === 'failed') {
        throw new ApiError(502, job.error?.code ?? 'tts_failed', job.error?.message ?? 'tts synthesis failed');
      }
      await new Promise((r) => setTimeout(r, this.pollMs));
    }
  }

  /** Long text (a chapter): submit, poll, return all sentences. */
  async synthesizeLong(text: string, allowFallback: boolean): Promise<CloudSentence[]> {
    const id = await this.submitJob(text, allowFallback);
    return this.waitForJob(id);
  }
}
