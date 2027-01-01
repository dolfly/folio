// DO-849 acceptance cross-validation, written by TO independently of the dev
// tests. Each block names the acceptance criterion it probes.
// v2: B1/B2 修复后改为断言正确行为（背压有界 / 失败上报）。
import { describe, expect, it } from 'vitest';
import { ReadAloud, type CloudAdapter, type LocalAdapter } from '@/tts/readaloud';
import { setLocale } from '@/i18n';
import { preprocessForMili } from '@/tts/preprocess';
import { chunkForSync } from '@/tts/cloud';
import { Player, type Sentence, type Sink } from '@/tts/player';
import type { MiliSentence } from '@/tts/mili';

class FakeSink implements Sink {
  sampleRate = 24000;
  currentTime = 0;
  play(audio: Float32Array) {
    return { durationSec: audio.length / this.sampleRate, stop: () => {} };
  }
}

/** A local engine that synthesizes instantly — much faster than playback,
 * exactly like the real mili wasm at 8–15× realtime. */
function instantLocal(audioPerSentence = 24000): LocalAdapter {
  return {
    async *synthesize(text: string): AsyncIterable<MiliSentence> {
      yield {
        text,
        offset: 0,
        audio: new Float32Array(audioPerSentence),
        spans: [{ utf16Start: 0, utf16End: text.length, startMs: 0, endMs: 1000 }],
      };
    },
  };
}

/** Build a Chinese book body of `sentences` sentences (~20 chars each). */
function book(sentences: number): string {
  return '春眠不觉晓处处闻啼鸟夜来风雨声花落知多少。'.repeat(sentences);
}

const tick = () => new Promise((r) => setImmediate(r));

describe('验收: 连续播放 1 小时级书稿内存不线性增长（按句流式）', () => {
  it('快引擎 + 长书：缓冲始终有界，不整章驻留', async () => {
    const sink = new FakeSink();
    const ra = new ReadAloud(book(120), {
      local: instantLocal(),
      cloud: null,
      decode: async () => new Float32Array(0),
      sink,
      cloudFallback: false,
      sampleRate: 24000,
    });
    const started = ra.start();
    let maxPending = 0;
    let maxBuffered = 0;
    // Drive playback in 1 s steps; each sentence takes ~2 steps (LEAD 0.05 s),
    // and the producer's promise chain needs a few microtask flushes per step.
    for (let t = 0; t < 260 && ra.player.playbackState !== 'ended'; t++) {
      sink.currentTime += 1;
      ra.player.tick();
      for (let i = 0; i < 5; i++) await tick();
      maxPending = Math.max(maxPending, ra.player.pending);
      maxBuffered = Math.max(maxBuffered, ra.player.bufferedSec());
    }
    await started;
    expect(ra.player.playbackState).toBe('ended');
    // Bounded by MAX_BUFFER_SEC (12 s) + one sentence in flight — independent
    // of book length (was: all 119 sentences queued before the fix).
    expect(maxPending).toBeLessThanOrEqual(14);
    expect(maxBuffered).toBeLessThanOrEqual(14);
  }, 20000);

  it('背压等待期间 stop() 能唤醒生产者并退出', async () => {
    const sink = new FakeSink();
    const ra = new ReadAloud(book(50), {
      local: instantLocal(),
      cloud: null,
      decode: async () => new Float32Array(0),
      sink,
      cloudFallback: false,
      sampleRate: 24000,
    });
    const started = ra.start();
    await tick();
    await tick();
    ra.stop(); // producer is parked in whenBufferedBelow; must not hang
    await started;
    expect(ra.player.playbackState).toBe('idle');
  });
});

describe('验收: 本地合成失败且未开云端兜底时上报并中止', () => {
  it('failing local engine → onError 且不再静默跳句', async () => {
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
    setLocale('zh-CN'); // pin locale so the error-message assertion matches
    await ra.start();
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0].message).toContain('本地朗读引擎失败');
  });

  it('本地失败 + 已开云端兜底 → 该句落云端并带降级标记', async () => {
    const failing: LocalAdapter = {
      async *synthesize(): AsyncIterable<MiliSentence> {
        throw new Error('boom');
      },
    };
    const cloud: CloudAdapter = {
      synthesize: async (text) => [
        { text, audioBytes: new Uint8Array([1]), format: 'audio/wav', source: 'edgetts', degraded: true },
      ],
    };
    const ra = new ReadAloud('第一句。', {
      local: failing,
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
});

describe('验收: 英文不逐字母拼读 / 金额与年份不出现三类错读', () => {
  it('￥1,299.00 读作金额且不留小数点（分句器不会误断）', () => {
    const r = preprocessForMili('定价￥1,299.00。');
    expect(r.text).toContain('一千二百九十九元');
    expect(r.text).not.toMatch(/[0-9.]/);
  });

  it('1998—2002年 逐位读且带「至」', () => {
    const r = preprocessForMili('从1998—2002年。');
    expect(r.text).toContain('一九九八年至二零零二年');
    expect(r.text).not.toMatch(/[0-9]/);
  });

  it('3.5%～7.8% 读作百分比区间', () => {
    const r = preprocessForMili('利率3.5%～7.8%。');
    expect(r.text).toContain('百分之三点五到百分之七点八');
    expect(r.text).not.toMatch(/[0-9.%]/);
  });

  it('英文串被音译，引擎文本里不再有拉丁字母', () => {
    const r = preprocessForMili('打开Web看看这个app。');
    expect(r.text).not.toMatch(/[A-Za-z]/);
    expect(r.hadEnglish).toBe(true);
  });

  it('mapBack 把改写后的高亮映回原书文字', () => {
    const original = '他花了￥1,299.00买书。';
    const r = preprocessForMili(original);
    const at = r.text.indexOf('一千二百九十九元') + 3;
    const back = r.mapBack(at);
    expect(back).not.toBeNull();
    expect(original.slice(back!.from, back!.to)).toBe('￥1,299.00');
  });

  it('mapBack 对未改写区逐字对应', () => {
    const r = preprocessForMili('你好世界。');
    expect(r.mapBack(2)).toEqual({ from: 2, to: 3 });
  });
});

describe('云端分块（≤200 字，分界符留在上块尾）', () => {
  it('分块拼接不丢字且块首不是逗号', () => {
    const text = '第一章开始，接着是很长的一段，'.repeat(30); // 420 chars
    const pieces = chunkForSync(text, 200);
    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces.every((p) => p.length <= 200)).toBe(true);
    expect(pieces.join('')).toBe(text);
    for (const p of pieces.slice(1)) {
      expect('，、。；').not.toContain(p[0]);
    }
  });
});

describe('播放器基线（TO 复测，独立于开发用例）', () => {
  it('播完的句子释放采样', () => {
    const sink = new FakeSink();
    const p = new Player(sink);
    const s: Sentence = {
      text: '你好。',
      audio: new Float32Array(24000),
      spans: [],
      source: 'local',
      startOffset: 0,
    };
    p.enqueue(s);
    p.finish();
    sink.currentTime = 2;
    p.tick();
    expect(s.audio.length).toBe(0);
    expect(p.playbackState).toBe('ended');
  });
});
