import { describe, expect, it } from 'vitest';
import { Player, type PlaybackHandle, type Sentence, type Sink } from '@/tts/player';

class FakeHandle implements PlaybackHandle {
  stopped = false;
  constructor(readonly audio: Float32Array, readonly when: number) {}
  get durationSec(): number {
    return this.audio.length / 24000;
  }
  stop(): void {
    this.stopped = true;
  }
}

class FakeSink implements Sink {
  sampleRate = 24000;
  currentTime = 0;
  handles: FakeHandle[] = [];
  play(audio: Float32Array, when: number): PlaybackHandle {
    const h = new FakeHandle(audio, when);
    this.handles.push(h);
    return h;
  }
}

function sentence(over: Partial<Sentence> = {}): Sentence {
  return {
    text: '你好。',
    audio: new Float32Array(24000), // 1 s
    spans: [
      { utf16Start: 0, utf16End: 1, startMs: 0, endMs: 500 },
      { utf16Start: 1, utf16End: 2, startMs: 500, endMs: 1000 },
    ],
    source: 'local',
    startOffset: 0,
    ...over,
  };
}

describe('Player', () => {
  it('starts playing on the first enqueue and ends when finished', () => {
    const sink = new FakeSink();
    const p = new Player(sink);
    const states: string[] = [];
    let ended = 0;
    p.onState((s) => states.push(s));
    p.onEnd(() => ended++);

    p.enqueue(sentence());
    expect(p.playbackState).toBe('playing');
    p.finish();

    sink.currentTime = 0.06 + 1; // past LEAD + duration
    p.tick();
    expect(p.playbackState).toBe('ended');
    expect(ended).toBe(1);
  });

  it('does not end while the producer is still streaming', () => {
    const sink = new FakeSink();
    const p = new Player(sink);
    let ended = 0;
    p.onEnd(() => ended++);

    p.enqueue(sentence());
    sink.currentTime = 0.06 + 1;
    p.tick();
    expect(p.playbackState).toBe('idle'); // waiting, not ended
    expect(ended).toBe(0);

    p.enqueue(sentence());
    expect(p.playbackState).toBe('playing');
    p.finish();
    sink.currentTime = 0.12 + 2;
    p.tick();
    expect(ended).toBe(1);
  });

  it('reports the character being spoken from its spans', () => {
    const sink = new FakeSink();
    const p = new Player(sink);
    const seen: number[] = [];
    p.onHighlight((h) => seen.push(h.charStart));

    p.enqueue(sentence());
    sink.currentTime = 0.3; // 0.25 s in → first span
    p.tick();
    expect(seen).toEqual([0]);

    sink.currentTime = 0.8; // 0.75 s in → second span
    p.tick();
    expect(seen).toEqual([0, 1]);
  });

  it('releases a sentence\'s samples once it has sounded', () => {
    const sink = new FakeSink();
    const p = new Player(sink);
    const s = sentence();
    p.enqueue(s);
    p.finish();
    sink.currentTime = 0.06 + 1;
    p.tick();
    expect(s.audio.length).toBe(0);
  });

  it('pauses and resumes without skipping', () => {
    const sink = new FakeSink();
    const p = new Player(sink);
    p.enqueue(sentence());

    sink.currentTime = 0.5;
    p.pause();
    expect(p.playbackState).toBe('paused');
    expect(sink.handles[0].stopped).toBe(true);

    p.resume();
    expect(p.playbackState).toBe('playing');
    // The resumed handle starts with the remaining samples.
    const resumed = sink.handles[1];
    expect(resumed.audio.length).toBe(24000 - Math.floor(0.45 * 24000));
  });

  it('stops and returns to idle', () => {
    const sink = new FakeSink();
    const p = new Player(sink);
    p.enqueue(sentence());
    p.stop();
    expect(p.playbackState).toBe('idle');
    expect(p.pending).toBe(0);
  });

  it('skips an empty-audio sentence without erroring (DO-886 D1)', () => {
    const sink = new FakeSink();
    const p = new Player(sink);
    const errors: Error[] = [];
    let ended = 0;
    p.onError((e) => errors.push(e));
    p.onEnd(() => ended++);

    p.enqueue(sentence({ audio: new Float32Array(0) }));
    p.enqueue(sentence()); // a real 1 s sentence follows
    p.finish();

    expect(errors).toEqual([]);
    expect(p.playbackState).toBe('playing');
    expect(sink.handles.length).toBe(1); // only the real sentence reached the sink
    expect(sink.handles[0].audio.length).toBe(24000);

    sink.currentTime = 0.06 + 1;
    p.tick();
    expect(p.playbackState).toBe('ended');
    expect(ended).toBe(1);
  });

  it('does not schedule an empty buffer when resuming at the very end', () => {
    const sink = new FakeSink();
    const p = new Player(sink);
    p.enqueue(sentence());
    p.enqueue(sentence());
    sink.currentTime = 0.5;
    p.pause();
    // Force the paused position to the very end of the current sentence.
    (p as unknown as { pausedElapsed: number }).pausedElapsed = 1.0;
    p.resume();
    // The current sentence is done; the next one (not an empty buffer) plays.
    expect(p.playbackState).toBe('playing');
    expect(sink.handles.length).toBe(2); // initial + the next sentence
    expect(sink.handles[1].audio.length).toBe(24000);
  });

  it('reports buffered seconds as queued audio plus the current remainder', () => {
    const sink = new FakeSink();
    const p = new Player(sink);
    p.enqueue(sentence()); // 1 s, now current
    p.enqueue(sentence()); // 1 s queued
    // current remainder ≈ 1 s + LEAD, queue = 1 s.
    expect(p.bufferedSec()).toBeCloseTo(2, 0);
    sink.currentTime = 0.5;
    p.tick();
    // half of the current sentence has played.
    expect(p.bufferedSec()).toBeCloseTo(1.5, 0);
  });

  it('whenBufferedBelow resolves immediately when under the limit', async () => {
    const sink = new FakeSink();
    const p = new Player(sink);
    await p.whenBufferedBelow(10);
    expect(p.playbackState).toBe('idle');
  });

  it('whenBufferedBelow waits until playback drains the buffer', async () => {
    const sink = new FakeSink();
    const p = new Player(sink);
    p.enqueue(sentence()); // 1 s, current
    p.enqueue(sentence()); // 1 s queued → ~2 s buffered
    let resolved = false;
    const waiting = p.whenBufferedBelow(0.5).then(() => {
      resolved = true;
    });
    await Promise.resolve();
    expect(resolved).toBe(false);
    // Finish the first sentence; the second becomes current (~1 s remaining).
    sink.currentTime = 1.2;
    p.tick();
    await Promise.resolve();
    expect(resolved).toBe(false);
    // Play most of the second; the remaining buffer drops below 0.5 s.
    sink.currentTime = 2.0;
    p.tick();
    await waiting;
    expect(resolved).toBe(true);
  });
});
