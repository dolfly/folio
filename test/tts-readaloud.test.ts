import { describe, expect, it } from 'vitest';
import { ReadAloud, planReadAloud, type CloudAdapter, type LocalAdapter } from '@/tts/readaloud';
import type { MiliSentence } from '@/tts/mili';
import type { Sentence, Sink } from '@/tts/player';
import { enUS } from '@/i18n/locales/en-US';

class FakeSink implements Sink {
  sampleRate = 24000;
  currentTime = 0;
  play(audio: Float32Array) {
    return { durationSec: audio.length / this.sampleRate, stop: () => {} };
  }
}

function localAdapter(): LocalAdapter {
  return {
    async *synthesize(text: string): AsyncIterable<MiliSentence> {
      yield {
        text,
        offset: 0,
        audio: new Float32Array(12000),
        spans: [{ utf16Start: 0, utf16End: text.length, startMs: 0, endMs: 500 }],
      };
    },
  };
}

describe('planReadAloud', () => {
  it('normalizes numbers and splits into sentences', () => {
    const plan = planReadAloud('定价￥1,299.00。第二句！');
    expect(plan.sentences.map((s) => s.text)).toEqual(['定价一千二百九十九元。', '第二句！']);
  });

  it('transliterates English so it is not spelled letter by letter', () => {
    const plan = planReadAloud('打开Web看看。');
    expect(plan.sentences[0].text).toBe('打开万维网看看。');
  });
});

describe('ReadAloud routing', () => {
  it('uses the local engine by default', async () => {
    const sink = new FakeSink();
    const ra = new ReadAloud('你好。世界。', {
      local: localAdapter(),
      cloud: null,
      decode: async () => new Float32Array(0),
      sink,
      cloudFallback: false,
      sampleRate: 24000,
    });
    const sources: string[] = [];
    ra.player.onSentence((s: Sentence) => sources.push(s.source));
    await ra.start();
    // The first sentence is scheduled immediately; the second waits for it.
    expect(sources).toEqual(['local']);
    sink.currentTime = 0.6;
    ra.player.tick();
    expect(sources).toEqual(['local', 'local']);
    expect(ra.player.pending).toBe(0);
  });

  it('falls back to cloud per sentence only when the switch is on', async () => {
    const cloud: CloudAdapter = {
      synthesize: async (text) => [
        { text, audioBytes: new Uint8Array([1]), format: 'audio/wav', source: 'edgetts', degraded: true },
      ],
    };
    const ra = new ReadAloud('你好。', {
      local: null,
      cloud,
      decode: async () => new Float32Array(24000),
      sink: new FakeSink(),
      cloudFallback: true,
      sampleRate: 24000,
    });
    const seen: Array<{ source: string; degraded: boolean }> = [];
    ra.player.onSentence((s) => seen.push({ source: s.source, degraded: !!s.degraded }));
    await ra.start();
    expect(seen).toEqual([{ source: 'cloud', degraded: true }]);
  });

  it('reports an error when neither engine is available', async () => {
    const ra = new ReadAloud('你好。', {
      local: null,
      cloud: null,
      decode: async () => new Float32Array(0),
      sink: new FakeSink(),
      cloudFallback: false,
      sampleRate: 24000,
    });
    const errors: Error[] = [];
    ra.player.onError((e) => errors.push(e));
    await ra.start();
    // The message is localised; the test env defaults to en-US (see readAloud.noEngine).
    expect(errors[0]?.message).toBe(enUS.readAloud.noEngine);
  });

  it('does not fall back to cloud when the switch is off', async () => {
    let cloudCalls = 0;
    const cloud: CloudAdapter = {
      synthesize: async (text) => {
        cloudCalls++;
        return [{ text, audioBytes: new Uint8Array([1]), format: 'audio/wav', source: 'edgetts', degraded: false }];
      },
    };
    const ra = new ReadAloud('你好。', {
      local: null,
      cloud,
      decode: async () => new Float32Array(0),
      sink: new FakeSink(),
      cloudFallback: false,
      sampleRate: 24000,
    });
    await ra.start();
    expect(cloudCalls).toBe(0);
  });

  it('surfaces a local failure instead of silently skipping sentences (B2)', async () => {
    const failing: LocalAdapter = {
      async *synthesize(): AsyncIterable<MiliSentence> {
        throw new Error('wasm out of memory');
      },
    };
    const ra = new ReadAloud('第一句。第二句。第三句。', {
      local: failing,
      cloud: null,
      decode: async () => new Float32Array(0),
      sink: new FakeSink(),
      cloudFallback: false,
      sampleRate: 24000,
    });
    const errors: Error[] = [];
    ra.player.onError((e) => errors.push(e));
    await ra.start();
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0].message).toBe(enUS.readAloud.localFailedNoCloud);
  });

  it('throttles the producer so a fast engine never queues the whole book (B1)', async () => {
    const sink = new FakeSink(); // clock frozen: nothing has played yet
    const instant: LocalAdapter = {
      async *synthesize(text: string): AsyncIterable<MiliSentence> {
        yield {
          text,
          offset: 0,
          audio: new Float32Array(24000), // 1 s
          spans: [{ utf16Start: 0, utf16End: text.length, startMs: 0, endMs: 1000 }],
        };
      },
    };
    const book = '春眠不觉晓处处闻啼鸟。'.repeat(120);
    const ra = new ReadAloud(book, {
      local: instant,
      cloud: null,
      decode: async () => new Float32Array(0),
      sink,
      cloudFallback: false,
      sampleRate: 24000,
    });
    const done = ra.start();
    // Let the producer run until it blocks on the buffer (frozen clock).
    for (let i = 0; i < 50; i++) await Promise.resolve();
    // Only ~12 s of audio may be buffered — not the whole 120-sentence book.
    expect(ra.player.pending).toBeLessThan(20);
    expect(ra.player.bufferedSec()).toBeLessThan(20);
    // Drain playback so the producer resumes and eventually finishes.
    let guard = 0;
    while (ra.player.playbackState !== 'ended' && guard++ < 6000) {
      sink.currentTime += 0.1;
      ra.player.tick();
      await Promise.resolve();
    }
    await done;
    expect(ra.player.playbackState).toBe('ended');
  });
});
