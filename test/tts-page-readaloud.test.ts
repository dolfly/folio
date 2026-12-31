import { describe, expect, it } from 'vitest';
import { PageReadAloud, type PageReadAloudOptions } from '@/tts/page-readaloud';
import { buildPageUnit, type PageUnit } from '@/tts/page-units';
import type { LocalAdapter, CloudAdapter } from '@/tts/readaloud';
import type { MiliSentence } from '@/tts/mili';
import type { PlaybackHandle, Sink } from '@/tts/player';

class FakeSink implements Sink {
  sampleRate = 24000;
  currentTime = 0;
  play(audio: Float32Array): PlaybackHandle {
    return { durationSec: audio.length / this.sampleRate, stop: () => {} };
  }
}

/** One 0.5 s chunk per sentence, local, always succeeding. */
function localAdapter(): LocalAdapter {
  return {
    async *synthesize(text: string): AsyncIterable<MiliSentence> {
      yield {
        text,
        offset: 0,
        audio: new Float32Array(12000), // 0.5 s
        spans: [{ utf16Start: 0, utf16End: text.length, startMs: 0, endMs: 500 }],
      };
    },
  };
}

function options(
  sink: FakeSink,
  events: {
    sentences?: Array<{ page: number; index: number; from: number; to: number }>;
    pageEnds?: number[];
  } = {},
  over: Partial<PageReadAloudOptions> = {},
): PageReadAloudOptions {
  return {
    local: localAdapter(),
    cloud: null,
    decode: async () => new Float32Array(0),
    sink,
    cloudFallback: false,
    sampleRate: 24000,
    onSentence: (page, index, from, to) => events.sentences?.push({ page, index, from, to }),
    onPageEnd: (page) => events.pageEnds?.push(page),
    ...over,
  };
}

describe('PageReadAloud', () => {
  it('reads a page sentence by sentence and reports raw offsets and page end', async () => {
    const sink = new FakeSink();
    const sentences: Array<{ page: number; index: number; from: number; to: number }> = [];
    const pageEnds: number[] = [];
    const controller = new PageReadAloud(options(sink, { sentences, pageEnds }));
    const unit = buildPageUnit(1, '你好。世界。');

    await controller.startPage(1, unit);
    // The first sentence starts immediately; the second is queued.
    expect(sentences).toEqual([{ page: 1, index: 0, from: 0, to: 3 }]);

    // Sentence 0 (0.5 s) finishes → sentence 1 starts.
    sink.currentTime = 0.6;
    controller.tick();
    expect(sentences[1]).toEqual({ page: 1, index: 1, from: 3, to: 6 });
    expect(pageEnds).toEqual([]);

    // Sentence 1 finishes → the page ends.
    sink.currentTime = 1.2;
    controller.tick();
    expect(pageEnds).toEqual([1]);
  });

  it('resumes mid-page from a saved sentence index', async () => {
    const sink = new FakeSink();
    const sentences: Array<{ page: number; index: number; from: number; to: number }> = [];
    const controller = new PageReadAloud(options(sink, { sentences }));
    const unit = buildPageUnit(1, '你好。世界。');

    await controller.startPage(1, unit, 1);
    expect(sentences.map((s) => s.index)).toEqual([1]);
    expect(sentences[0]).toMatchObject({ page: 1, from: 3, to: 6 });
  });

  it('falls back to cloud per sentence with provenance', async () => {
    const sink = new FakeSink();
    const cloud: CloudAdapter = {
      synthesize: async (text) => [
        { text, audioBytes: new Uint8Array([1]), format: 'audio/wav', source: 'edgetts', degraded: true },
      ],
    };
    const controller = new PageReadAloud(
      options(sink, {}, { local: null, cloud, cloudFallback: true, decode: async () => new Float32Array(24000) }),
    );
    await controller.startPage(1, buildPageUnit(1, '你好。'));
    const sent = controller.player.currentSentence;
    expect(sent?.source).toBe('cloud');
    expect(sent?.degraded).toBe(true);
  });

  it('does not fall back to cloud when the switch is off', async () => {
    const sink = new FakeSink();
    let cloudCalls = 0;
    const cloud: CloudAdapter = {
      synthesize: async (text) => {
        cloudCalls++;
        return [{ text, audioBytes: new Uint8Array([1]), format: 'audio/wav', source: 'edgetts', degraded: false }];
      },
    };
    const errors: Error[] = [];
    const failing: LocalAdapter = {
      async *synthesize(): AsyncIterable<MiliSentence> {
        throw new Error('boom');
      },
    };
    const controller = new PageReadAloud(options(sink, {}, { local: failing, cloud, cloudFallback: false }));
    controller.player.onError((e) => errors.push(e));
    await controller.startPage(1, buildPageUnit(1, '你好。'));
    expect(cloudCalls).toBe(0);
    expect(errors[0]?.message).toBe('The local read-aloud engine failed — enable the cloud fallback and try again');
  });

  it('reports an error when neither engine is available', async () => {
    const sink = new FakeSink();
    const errors: Error[] = [];
    const controller = new PageReadAloud(options(sink, {}, { local: null }));
    controller.player.onError((e) => errors.push(e));
    await controller.startPage(1, buildPageUnit(1, '你好。'));
    expect(errors[0]?.message).toBe('No read-aloud engine available');
  });

  it('stop() suppresses the page-end report', async () => {
    const sink = new FakeSink();
    const pageEnds: number[] = [];
    const controller = new PageReadAloud(options(sink, { pageEnds }));
    await controller.startPage(1, buildPageUnit(1, '你好。'));
    controller.stop();
    sink.currentTime = 5;
    controller.tick();
    expect(pageEnds).toEqual([]);
  });

  it('starting a new page abandons the previous page mid-production', async () => {
    const sink = new FakeSink();
    const seen: number[] = [];
    const slow: LocalAdapter = {
      async *synthesize(text: string): AsyncIterable<MiliSentence> {
        await new Promise((r) => setTimeout(r, 10));
        yield {
          text,
          offset: 0,
          audio: new Float32Array(12000),
          spans: [{ utf16Start: 0, utf16End: text.length, startMs: 0, endMs: 500 }],
        };
      },
    };
    const controller = new PageReadAloud({
      ...options(sink, {}),
      local: slow,
      onSentence: (page) => seen.push(page),
    });

    const unit1: PageUnit = { page: 1, raw: '甲。', sentences: [{ index: 0, from: 0, to: 2, text: '甲。' }] };
    const unit2: PageUnit = { page: 2, raw: '丙。', sentences: [{ index: 0, from: 0, to: 2, text: '丙。' }] };

    const p1 = controller.startPage(1, unit1);
    const p2 = controller.startPage(2, unit2);
    await Promise.all([p1, p2]);

    // Only page 2's sentence may have been enqueued.
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((p) => p === 2)).toBe(true);
  });
});
