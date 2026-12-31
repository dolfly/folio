import { describe, expect, it, vi } from 'vitest';
import { CloudTTSEngine, base64ToBytes, chunkForSync, MAX_SYNC_CHARS } from '@/tts/cloud';

describe('base64ToBytes', () => {
  it('decodes base64 into bytes', () => {
    expect([...base64ToBytes('aGVsbG8=')]).toEqual([104, 101, 108, 108, 111]);
  });
});

describe('chunkForSync', () => {
  it('returns short text unchanged', () => {
    expect(chunkForSync('短句。')).toEqual(['短句。']);
  });

  it('splits long text at a comma, never exceeding the cap', () => {
    const piece = '，'.repeat(0) + '字'.repeat(120);
    const text = piece + '，' + piece;
    const chunks = chunkForSync(text, MAX_SYNC_CHARS);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(MAX_SYNC_CHARS);
  });

  it('keeps the delimiter at the end of the previous chunk', () => {
    const piece = '字'.repeat(120);
    const text = piece + '，' + piece;
    const chunks = chunkForSync(text, MAX_SYNC_CHARS);
    expect(chunks.length).toBe(2);
    expect(chunks[0].endsWith('，')).toBe(true);
    expect(chunks.join('')).toBe(text);
  });
});

describe('CloudTTSEngine', () => {
  it('synthesizes one short sentence through the sync endpoint', async () => {
    const calls: Array<{ input: string; init?: RequestInit }> = [];
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ input: String(input), init });
      return new Response(
        JSON.stringify({ audio: 'aGVsbG8=', format: 'audio/mpeg', source: 'edgetts', degraded: true }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;
    const engine = new CloudTTSEngine({ base: 'https://x/api', token: 't', fetchFn });
    const out = await engine.synthesize('你好。', true);

    expect(calls[0].input).toBe('https://x/api/tts/synthesize');
    expect(calls[0].init).toMatchObject({
      method: 'POST',
      headers: expect.objectContaining({ Authorization: 'Bearer t' }),
    });
    const body = JSON.parse(String(calls[0].init?.body));
    expect(body).toEqual({ text: '你好。', allowCloudFallback: true });
    expect(out.source).toBe('edgetts');
    expect(out.degraded).toBe(true);
    expect([...out.audioBytes]).toEqual([104, 101, 108, 108, 111]);
  });

  it('polls an async job until done and returns its sentences', async () => {
    const urls: string[] = [];
    let n = 0;
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      urls.push(String(input));
      n++;
      if (n === 1) return new Response(JSON.stringify({ job: { id: 'tts-1' } }), { status: 200 });
      if (n === 2) return new Response(JSON.stringify({ job: { id: 'tts-1', status: 'running' } }), { status: 200 });
      return new Response(JSON.stringify({
        job: {
          id: 'tts-1', status: 'done', degraded: false,
          sentences: [{ index: 0, text: '你好。', source: 'voxcpm', degraded: false, format: 'audio/wav', audio: 'aGVsbG8=' }],
        },
      }), { status: 200 });
    }) as unknown as typeof fetch;

    const engine = new CloudTTSEngine({ base: 'https://x/api', token: null, fetchFn, pollMs: 1 });
    const sentences = await engine.synthesizeLong('你好。', false);
    expect(sentences).toHaveLength(1);
    expect(sentences[0].source).toBe('voxcpm');
    expect(urls[1]).toBe('https://x/api/tts/jobs/tts-1');
  });
});
