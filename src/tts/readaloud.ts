// The read-aloud orchestrator: preprocess → split → synthesize (local first,
// cloud only as an opt-in fallback) → stream into the player, with every
// sentence's provenance and highlight mapped back onto the original text.
//
// Routing policy (v1): preprocessing always runs in the local shape — numbers
// and amounts normalized, English transliterated — so neither engine ever
// spells letters one by one. The cloud is only an *availability* fallback:
// when the local engine is absent or a sentence fails, and the user switched
// the cloud fallback on, that sentence is synthesized by the server (which
// answers source/degraded so the reader can show what left the device).

import { preprocessForMili, type PreprocessResult } from './preprocess';
import { splitSentences } from './split';
import { Player, type Sink } from './player';
import type { MiliSentence } from './mili';

export interface PlannedSentence {
  text: string;
  /** UTF-16 offset of `text` in the preprocessed text. */
  offset: number;
}

export interface Plan {
  result: PreprocessResult;
  sentences: PlannedSentence[];
}

export function planReadAloud(text: string): Plan {
  const result = preprocessForMili(text);
  const sentences: PlannedSentence[] = [];
  let at = 0;
  for (const s of splitSentences(result.text)) {
    const from = result.text.indexOf(s, at);
    sentences.push({ text: s, offset: from < 0 ? at : from });
    at = (from < 0 ? at : from) + s.length;
  }
  return { result, sentences };
}

export interface LocalAdapter {
  /** Synthesize one preprocessed sentence, yielding its ≤60-char pieces. */
  synthesize(text: string): AsyncIterable<MiliSentence>;
}

export interface CloudChunk {
  /** The piece of preprocessed text this audio speaks. */
  text: string;
  audioBytes: Uint8Array;
  format: string;
  source: 'voxcpm' | 'edgetts';
  degraded: boolean;
}

export interface CloudAdapter {
  /** Synthesize one preprocessed sentence (split to ≤ 200 chars if needed). */
  synthesize(text: string, allowFallback: boolean): Promise<CloudChunk[]>;
}

export type Decode = (bytes: Uint8Array, format: string) => Promise<Float32Array>;

export interface ReadAloudOptions {
  local: LocalAdapter | null;
  cloud: CloudAdapter | null;
  decode: Decode;
  sink: Sink;
  /** Whether the user switched the cloud fallback on. */
  cloudFallback: boolean;
  /** Sample rate of the sink (drives the cloud sentence's span duration). */
  sampleRate: number;
}

export class ReadAloud {
  readonly plan: Plan;
  readonly player: Player;

  private text: string;
  private opts: ReadAloudOptions;
  private aborted = false;

  constructor(text: string, opts: ReadAloudOptions) {
    this.text = text;
    this.opts = opts;
    this.plan = planReadAloud(text);
    this.player = new Player(opts.sink);
  }

  /** A preprocessed offset → a range in the original text (for highlight). */
  private originalRange(preStart: number, preEnd: number): { from: number; to: number } {
    const first = this.plan.result.mapBack(preStart);
    const last = this.plan.result.mapBack(Math.max(preStart, preEnd - 1));
    return { from: first?.from ?? 0, to: last?.to ?? 0 };
  }

  private enqueueLocal(sentence: PlannedSentence, chunk: MiliSentence): void {
    const base = sentence.offset + chunk.offset;
    const sent = this.originalRange(sentence.offset, sentence.offset + sentence.text.length);
    const text = this.text.slice(sent.from, sent.to);
    const spans = chunk.spans.map((sp) => {
      const a = this.originalRange(base + sp.utf16Start, base + sp.utf16End);
      return { utf16Start: a.from - sent.from, utf16End: a.to - sent.from, startMs: sp.startMs, endMs: sp.endMs };
    });
    this.player.enqueue({ text, audio: chunk.audio, spans, source: 'local', startOffset: 0 });
  }

  private async enqueueCloud(sentence: PlannedSentence, chunk: CloudChunk): Promise<void> {
    const audio = await this.opts.decode(chunk.audioBytes, chunk.format);
    const at = sentence.text.indexOf(chunk.text);
    const base = at < 0 ? 0 : at;
    const sent = this.originalRange(sentence.offset + base, sentence.offset + base + chunk.text.length);
    const text = this.text.slice(sent.from, sent.to);
    const endMs = (audio.length / this.opts.sampleRate) * 1000;
    this.player.enqueue({
      text,
      audio,
      spans: [{ utf16Start: 0, utf16End: text.length, startMs: 0, endMs }],
      source: 'cloud',
      degraded: chunk.degraded,
      startOffset: 0,
    });
  }

  /** Begin reading. Resolves once everything is enqueued (playback may continue). */
  async start(): Promise<void> {
    this.aborted = false;
    for (const sentence of this.plan.sentences) {
      if (this.aborted) return;
      await this.speak(sentence);
    }
    this.player.finish();
  }

  private async speak(sentence: PlannedSentence): Promise<void> {
    if (this.opts.local) {
      try {
        for await (const chunk of this.opts.local.synthesize(sentence.text)) {
          if (this.aborted) return;
          this.enqueueLocal(sentence, chunk);
        }
        return;
      } catch {
        // Fall through to the cloud only when the user opted in.
      }
    }
    if (this.opts.cloud && this.opts.cloudFallback) {
      try {
        const chunks = await this.opts.cloud.synthesize(sentence.text, true);
        for (const chunk of chunks) {
          if (this.aborted) return;
          await this.enqueueCloud(sentence, chunk);
        }
        return;
      } catch (err) {
        this.player.error(err instanceof Error ? err : new Error(String(err)));
        return;
      }
    }
    if (!this.opts.local) {
      this.player.error(new Error('没有可用的朗读引擎'));
    }
  }

  stop(): void {
    this.aborted = true;
    this.player.stop();
  }

  pause(): void {
    this.player.pause();
  }

  resume(): void {
    this.player.resume();
  }
}
