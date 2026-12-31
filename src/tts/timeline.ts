// The highlight timeline: how a sentence's audio maps onto the characters it
// speaks. mili-tts drives every audio frame from the same predicted per-token
// durations that it reports, so a token's start/end in milliseconds is exact to
// within one frame (hop samples at sampleRate — 10.67 ms for the 24 kHz / 256
// hop voice). This module turns the engine's raw output into UTF-16 spans with
// timestamps, and answers "which character is being spoken at time t".

/** One spoken piece of text with its place in the sentence and its time in the audio. */
export interface TimingSpan {
  /** Start of the text in UTF-16 code units (matches JS String.slice). */
  utf16Start: number;
  /** End (exclusive) of the text in UTF-16 code units. */
  utf16End: number;
  /** When the span starts sounding, in milliseconds from the sentence's first sample. */
  startMs: number;
  /** When the span stops sounding, in milliseconds. */
  endMs: number;
}

/** The shape `mili.read()` returns for one symbol: null is a pause/edge with no text. */
export interface SymbolSpan {
  utf16_start: number;
  utf16_end: number;
}

/**
 * Build a sentence's character spans from mili's per-token output.
 *
 * `symbolSpans` is aligned with `durations`: token i sounds for `durations[i]`
 * frames and, when `symbolSpans[i]` is non-null, covers
 * `[symbolSpans[i].utf16_start, symbolSpans[i].utf16_end)` of the sentence.
 * A null span is a pause or a sentence edge — it advances time but maps to no
 * text and is dropped from the result.
 */
export function timingSpans(
  symbolSpans: Array<SymbolSpan | null>,
  durations: number[],
  sampleRate: number,
  hop: number,
): TimingSpan[] {
  const msPerFrame = (hop * 1000) / sampleRate;
  const out: TimingSpan[] = [];
  let frames = 0;
  for (let i = 0; i < durations.length; i++) {
    const startMs = frames * msPerFrame;
    const endMs = (frames + durations[i]) * msPerFrame;
    const span = symbolSpans[i];
    if (span && span.utf16_end > span.utf16_start) {
      out.push({ utf16Start: span.utf16_start, utf16End: span.utf16_end, startMs, endMs });
    }
    frames += durations[i];
  }
  return out;
}

/** Index into `spans` of the span sounding at `ms`, or -1 when none does. */
export function spanIndexAt(spans: TimingSpan[], ms: number): number {
  let lo = 0;
  let hi = spans.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const s = spans[mid];
    if (ms < s.startMs) hi = mid - 1;
    else if (ms >= s.endMs) lo = mid + 1;
    else return mid;
  }
  return -1;
}

// ------------------------------------------------------------------ inter-sentence silence
// Ported from the upstream demo's web/site/reading.js `rest()` / `rested()`.
// Each sentence is spoken on its own, so the model gives its end about .1 s
// however it ends; within a sentence a comma gets about .45 s, and the next
// sentence brings .13–.27 s more. `rest()` returns the *extra* silence to add,
// measured by `rested()` from the sentence's last audible sample.

/** Extra silence (seconds) after a sentence, given the next sentence's symbols. */
export function restSeconds(
  text: string,
  symbols: string[],
  symbolSpans: Array<SymbolSpan | null>,
  nextSymbolSpans?: Array<SymbolSpan | null>,
): number {
  const ends = lastSpan(symbolSpans)?.utf16_end;
  const begins = nextSymbolSpans && firstSpan(nextSymbolSpans)?.utf16_start;
  if (begins === undefined || ends === undefined) return 0;
  if (/[\n\r]/.test(text.slice(ends, begins))) return 0.75;
  const mark = symbols.at(-2) ?? '';
  return /^[。.!?！？…]$/.test(mark) ? 0.5 : /^[，,;；]$/.test(mark) ? 0.25 : 0;
}

function lastSpan(spans: Array<SymbolSpan | null>): SymbolSpan | null {
  for (let i = spans.length - 1; i >= 0; i--) if (spans[i]) return spans[i];
  return null;
}

function firstSpan(spans: Array<SymbolSpan | null>): SymbolSpan | null {
  for (const s of spans) if (s) return s;
  return null;
}

/**
 * `audio` with silence appended so nothing sounds in its last `seconds`, in
 * whole frames of `hop` samples. 0 (or already-silent audio) leaves it as is.
 */
export function rested(audio: Float32Array, seconds: number, sampleRate: number, hop: number): Float32Array {
  if (!seconds) return audio;
  const size = Math.max(1, Math.round(sampleRate / 100));
  let last = -1;
  for (let at = 0; at < audio.length; at += size) {
    const end = Math.min(audio.length, at + size);
    let sum = 0;
    for (let i = at; i < end; i++) sum += audio[i] * audio[i];
    if (Math.min(1, Math.sqrt(sum / (end - at)) * 4) > 0.04) last = end - 1;
  }
  // `last` is the absolute sample index of the last audible sample, so the
  // audible span is `last + 1` samples. Multiplying it by `size` again (as an
  // earlier version did) made the silence hundreds of seconds long whenever
  // mili.read() split a >60-char sentence — DO-843 rd_verify #6.
  const frames = Math.ceil(((last + 1) + seconds * sampleRate - audio.length) / hop);
  if (frames <= 0) return audio;
  const out = new Float32Array(audio.length + frames * hop);
  out.set(audio);
  return out;
}
