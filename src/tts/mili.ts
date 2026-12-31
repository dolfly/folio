// The local mili-tts WebAssembly engine (DO-847). Everything runs on this
// device: the zh_frontend + mili-yomi prosody model + voice model, all in one
// wasm module. The wasm and glue are pinned to the dolfly/mili-tts release
// built in DO-847; the model weights are pinned to the upstream
// kevinzhow/mili-tts revision (Apache-2.0, redistributable). Assets are fetched
// through the Cache API so they stay on the device after the first download —
// that is what keeps read-aloud working offline without the cloud fallback.
//
// The engine returns one sentence at a time (mili.read() splits to ≤ 60 chars
// and speak() runs one sentence per call), so the reader never holds a whole
// chapter in memory.

import { timingSpans, restSeconds, rested, type TimingSpan } from './timeline';

export interface MiliAssets {
  /** wasm-bindgen glue JS (module text or URL), e.g. mili_web_simd128.js. */
  glueUrl: string;
  /** The compiled wasm bytes, e.g. mili_web_simd128_bg.wasm. */
  wasmUrl: string;
  /** Prosody model (mili-yomi-zh). */
  yomiUrl: string;
  /** Voice model (mili-tts-zh-*). */
  voiceUrl: string;
}

export interface MiliOptions {
  assets: MiliAssets;
  /** Which voice inside the voice file to use (default 0). */
  voice?: number;
  /** Playback speed multiplier (default 1). */
  speed?: number;
  /** Pitch shift in semitones (default 0). */
  pitch?: number;
  /** Synthesis seed (default 0, deterministic). */
  seed?: number;
  /** Cache name for the model assets (default "mili-tts"). */
  cacheName?: string;
  /** Receives (bytesLoaded, bytesTotal) while the models download. */
  onProgress?: (loaded: number, total: number) => void;
}

/** One sentence mili.read() returned (parsed). */
export interface ReadSentence {
  symbols: string[];
  tones: number[];
  pinyin: string[];
  symbol_spans: Array<{ utf16_start: number; utf16_end: number } | null>;
}

export function parseRead(json: string): ReadSentence[] {
  return JSON.parse(json) as ReadSentence[];
}

export interface MiliSentence {
  /** The sub-sentence's text, sliced from what synthesize() was given. */
  text: string;
  /** Start of `text` within the text passed to synthesize(), in UTF-16. */
  offset: number;
  audio: Float32Array;
  /** Character spans within `text` (local to it). */
  spans: TimingSpan[];
}

// Minimal typings for the wasm-bindgen glue (built with --no-typescript).
interface SpeechHandle {
  audio(): Float32Array;
  durations(): number[];
  f0(): Float32Array;
  free(): void;
}
interface MiliInstance {
  load_yomi(bytes: Uint8Array): void;
  load_voice(): number;
  read(text: string): string;
  speak(symbols: string[], tones: Uint8Array, model: number, who: number, speed: number, pitchShift: number, seed: number): SpeechHandle;
  sample_rate(): number;
  hop(): number;
}
interface MiliGlue {
  default(opts: { module_or_path: Uint8Array }): Promise<void>;
  Mili: new () => MiliInstance;
  reserve(bytes: number): number;
  wasm_memory(): WebAssembly.Memory;
}

export interface LoadedMili {
  /** Speak a whole text, sentence by sentence, in order. */
  synthesize(text: string): AsyncGenerator<MiliSentence>;
  sampleRate: number;
  hop: number;
  voiceCount: number;
}

async function download(url: string, cacheName: string, received?: (n: number) => void): Promise<Uint8Array> {
  const cache = typeof caches !== 'undefined' ? await caches.open(cacheName).catch(() => null) : null;
  let response = (await cache?.match(url)) ?? null;
  if (!response) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${url}: ${res.status}`);
    response = res;
    await cache?.put(url, response.clone()).catch(() => {});
  }
  const total = Number(response.headers.get('content-length') ?? 0);
  const reader = response.body!.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    length += value.length;
    received?.(length);
    if (total) void total;
  }
  const bytes = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.length;
  }
  return bytes;
}

/** Load the engine. Resolves once the models are ready to synthesize. */
export async function loadMili(opts: MiliOptions): Promise<LoadedMili> {
  const cacheName = opts.cacheName ?? 'mili-tts';
  const { glueUrl, wasmUrl, yomiUrl, voiceUrl } = opts.assets;
  const sizes: Record<string, number> = {};
  let got = 0;
  const onProgress = opts.onProgress;
  const report = () => {
    if (onProgress) {
      const total = Object.values(sizes).reduce((a, b) => a + b, 0);
      onProgress(got, total);
    }
  };
  const received = (url: string) => (n: number) => {
    sizes[url] = Math.max(sizes[url] ?? 0, n);
    got = Object.entries(sizes).reduce((a, [, v]) => a + v, 0);
    report();
  };

  const [glueText, wasm, yomi, voiceBytes] = await Promise.all([
    download(glueUrl, cacheName, received(glueUrl)).then(bytesToText),
    download(wasmUrl, cacheName, received(wasmUrl)),
    download(yomiUrl, cacheName, received(yomiUrl)),
    download(voiceUrl, cacheName, received(voiceUrl)),
  ]);

  // Import the glue from a blob URL so a cross-origin release asset needs no
  // CORS for the module load itself (the fetch above already handled caching).
  const blob = new Blob([glueText], { type: 'text/javascript' });
  const url = URL.createObjectURL(blob);
  let glue: MiliGlue;
  try {
    glue = (await import(/* @vite-ignore */ url)) as unknown as MiliGlue;
  } finally {
    URL.revokeObjectURL(url);
  }

  await glue.default({ module_or_path: wasm });
  const mili = new glue.Mili();
  mili.load_yomi(yomi);
  const reserve = glue.reserve(voiceBytes.length);
  new Uint8Array(glue.wasm_memory().buffer, reserve, voiceBytes.length).set(voiceBytes);
  const model = mili.load_voice();

  const sampleRate = mili.sample_rate();
  const hop = mili.hop();
  const who = opts.voice ?? 0;
  const speed = opts.speed ?? 1;
  const pitch = (opts.pitch ?? 0) * (Math.LN2 / 12);
  const seed = opts.seed ?? 0;

  async function* synthesize(text: string): AsyncGenerator<MiliSentence> {
    const sentences = parseRead(mili.read(text));
    for (let i = 0; i < sentences.length; i++) {
      const s = sentences[i];
      const speech = mili.speak(s.symbols, new Uint8Array(s.tones), model, who, speed, pitch, seed);
      try {
        let audio = speech.audio();
        const durations = speech.durations();
        // The spans index into `text`; the sub-sentence is the covered range.
        let lo = Infinity;
        let hi = 0;
        for (const sp of s.symbol_spans) {
          if (!sp) continue;
          lo = Math.min(lo, sp.utf16_start);
          hi = Math.max(hi, sp.utf16_end);
        }
        if (lo === Infinity) continue; // nothing to say (pause-only edge)
        const sentText = text.slice(lo, hi);
        const local = s.symbol_spans.map((sp) =>
          sp ? { utf16_start: sp.utf16_start - lo, utf16_end: sp.utf16_end - lo } : null,
        );
        const spans = timingSpans(local, durations, sampleRate, hop);
        // Inter-sentence pause, as the demo's reading.js does: the gap after a
        // sentence depends on the punctuation and on what follows it.
        const rest = restSeconds(text, s.symbols, s.symbol_spans, sentences[i + 1]?.symbol_spans);
        audio = rested(audio, rest, sampleRate, hop);
        yield { text: sentText, offset: lo, audio, spans };
      } finally {
        speech.free();
      }
    }
  }

  return { synthesize, sampleRate, hop, voiceCount: 1 };
}

function bytesToText(bytes: Uint8Array): string {
  return new TextDecoder('utf-8').decode(bytes);
}
