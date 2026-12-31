import { describe, expect, it } from 'vitest';
import { timingSpans, spanIndexAt, restSeconds, rested } from '@/tts/timeline';

// The 24 kHz / 256 hop voice: one frame = 256/24000 s = 10.67 ms.
const RATE = 24000;
const HOP = 256;

describe('timingSpans', () => {
  it('maps token frames onto UTF-16 spans at one-frame resolution', () => {
    const spans = timingSpans(
      [
        { utf16_start: 0, utf16_end: 1 },
        { utf16_start: 1, utf16_end: 2 },
      ],
      [10, 10],
      RATE,
      HOP,
    );
    const ms = (HOP * 1000) / RATE; // 10.666...ms per frame
    expect(spans).toHaveLength(2);
    expect(spans[0].utf16Start).toBe(0);
    expect(spans[0].startMs).toBe(0);
    expect(spans[0].endMs).toBeCloseTo(10 * ms, 6);
    expect(spans[1].utf16Start).toBe(1);
    expect(spans[1].startMs).toBeCloseTo(10 * ms, 6);
    expect(spans[1].endMs).toBeCloseTo(20 * ms, 6);
  });

  it('skips null spans (pauses) but still advances their time', () => {
    const spans = timingSpans(
      [null, { utf16_start: 0, utf16_end: 1 }],
      [5, 10],
      RATE,
      HOP,
    );
    expect(spans).toHaveLength(1);
    const ms = (HOP * 1000) / RATE;
    expect(spans[0].startMs).toBeCloseTo(5 * ms, 6); // the pause advanced 5 frames
  });
});

describe('spanIndexAt', () => {
  const spans = [
    { utf16Start: 0, utf16End: 1, startMs: 0, endMs: 100 },
    { utf16Start: 1, utf16End: 2, startMs: 100, endMs: 200 },
    { utf16Start: 2, utf16End: 3, startMs: 200, endMs: 300 },
  ];

  it('finds the span that is sounding at a time', () => {
    expect(spanIndexAt(spans, 50)).toBe(0);
    expect(spanIndexAt(spans, 150)).toBe(1);
    expect(spanIndexAt(spans, 250)).toBe(2);
  });

  it('returns -1 before and after the audio', () => {
    expect(spanIndexAt(spans, -1)).toBe(-1);
    expect(spanIndexAt(spans, 300)).toBe(-1);
  });
});

describe('restSeconds', () => {
  const span = (start: number, end: number) => ({ utf16_start: start, utf16_end: end });

  it('returns 0 with no next sentence', () => {
    expect(restSeconds('你好。', ['好', '。', ''], [span(0, 1), span(1, 2), null])).toBe(0);
  });

  it('returns 0.75 s across a line break', () => {
    expect(restSeconds('甲\n乙', [], [span(0, 1)], [span(2, 3)])).toBe(0.75);
  });

  it('returns 0.5 s after a sentence-ending mark', () => {
    expect(
      restSeconds('你好。', ['好', '。', ''], [span(0, 1), span(1, 2), null], [span(2, 3)]),
    ).toBe(0.5);
  });

  it('returns 0.25 s after a comma', () => {
    expect(
      restSeconds('你好，', ['好', '，', ''], [span(0, 1), span(1, 2), null], [span(2, 3)]),
    ).toBe(0.25);
  });
});

describe('rested', () => {
  it('returns the same audio when no silence is requested', () => {
    const a = new Float32Array([0.5, 0.6, 0.7]);
    expect(rested(a, 0, RATE, HOP)).toBe(a);
  });

  it('appends whole frames of silence', () => {
    const a = new Float32Array([1, 0, 0, 0, 0, 0, 0, 0]);
    const out = rested(a, 0.5, RATE, HOP);
    expect(out.length).toBeGreaterThan(a.length);
    expect((out.length - a.length) % HOP).toBe(0);
    // The tail is silence.
    for (let i = a.length; i < out.length; i++) expect(out[i]).toBe(0);
  });

  it('never pads more than the requested seconds of silence (DO-843 #6 regression)', () => {
    // 1 s of loud audio. The old `(last+1)*size` formula treated the absolute
    // sample index `last` as a block count, inflating the silence to hundreds
    // of seconds whenever mili.read() split a >60-char sentence into several
    // sub-sentences with an inter-sentence rest.
    const a = new Float32Array(RATE);
    a.fill(0.5);
    const seconds = 0.5;
    const out = rested(a, seconds, RATE, HOP);
    expect(out.length).toBeGreaterThanOrEqual(a.length + seconds * RATE);
    expect(out.length).toBeLessThanOrEqual(a.length + seconds * RATE + 2 * HOP);
    for (let i = a.length; i < out.length; i++) expect(out[i]).toBe(0);
  });
});
