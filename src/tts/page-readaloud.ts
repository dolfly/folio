// Page-scoped read-aloud controller.
//
// Where the old `ReadAloud` orchestrator (src/tts/readaloud.ts) flattened a whole
// book and streamed it start to finish, this controller reads ONE page at a time:
// the caller (the Vue bridge) feeds it the current page/spread, and it synthesizes
// that page's sentence units, streams them into the player, and reports
//   - `onSentence(page, index, from, to)` when a sentence starts sounding, so the
//     bridge can draw that sentence's in-page wash, and
//   - `onPageEnd(page)` once every sentence of the page has been produced AND the
//     player has drained, so the bridge can advance to the next page/spread.
//
// Routing stays exactly the same as before: local mili first, cloud only as an
// opt-in availability fallback, every sentence's provenance carried through.

import { Player, type Sink, type Sentence } from './player';
import { tf } from '../i18n';
import type { LocalAdapter, CloudAdapter, Decode } from './readaloud';
import type { PageUnit, PageSentenceUnit } from './page-units';

/** How much unplayed audio the producer may buffer ahead of the playhead. */
const MAX_BUFFER_SEC = 12;

export interface PageReadAloudOptions {
  local: LocalAdapter | null;
  cloud: CloudAdapter | null;
  decode: Decode;
  sink: Sink;
  /** Whether the user switched the cloud fallback on. */
  cloudFallback: boolean;
  /** Sample rate of the sink (drives sentence span durations). */
  sampleRate: number;
  /** A sentence started playing; `from`/`to` are raw page offsets (for the wash). */
  onSentence(page: number, index: number, from: number, to: number): void;
  /** Every sentence of `page` has been produced and the player has drained. */
  onPageEnd(page: number): void;
}

interface OrderItem {
  page: number;
  index: number;
  from: number;
  to: number;
}

function concat(chunks: Float32Array[]): Float32Array {
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Float32Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

export class PageReadAloud {
  readonly player: Player;

  private opts: PageReadAloudOptions;
  private aborted = false;
  /** Bumped on every startPage/stop; stale produce loops see it and bail. */
  private generation = 0;
  private page = 0;
  private unit: PageUnit | null = null;
  /** Enqueue order, shifted as each sentence starts (mirrors the player queue). */
  private order: OrderItem[] = [];
  private current: OrderItem | null = null;
  private producedAll = false;
  private started = false;
  private pageEnded = false;

  constructor(opts: PageReadAloudOptions) {
    this.opts = opts;
    this.player = new Player(opts.sink);
    this.player.onSentence(() => this.handleSentence());
  }

  /** Index of the sentence currently sounding (0 when none yet). */
  get currentIndex(): number {
    return this.current?.index ?? 0;
  }

  private handleSentence(): void {
    const meta = this.order.shift();
    if (!meta) return;
    this.current = meta;
    this.opts.onSentence(meta.page, meta.index, meta.from, meta.to);
  }

  /**
   * Read `unit` (a single page), starting from `resumeIndex` (for a reopen that
   * continues mid-page). Drops anything the previous page still had queued.
   */
  async startPage(page: number, unit: PageUnit, resumeIndex = 0): Promise<void> {
    this.generation += 1;
    const gen = this.generation;
    this.aborted = false;
    this.pageEnded = false;
    this.page = page;
    this.unit = unit;
    this.order.length = 0;
    this.current = null;
    this.producedAll = false;
    this.started = false;
    this.player.stop(); // drop the previous page's queue
    await this.produce(gen, unit.sentences.slice(Math.max(0, resumeIndex)));
  }

  private async produce(gen: number, sentences: PageSentenceUnit[]): Promise<void> {
    try {
      for (const s of sentences) {
        if (this.aborted || gen !== this.generation) return;
        await this.player.whenBufferedBelow(MAX_BUFFER_SEC);
        if (this.aborted || gen !== this.generation) return;
        await this.speak(gen, s);
      }
      if (gen === this.generation && !this.aborted) this.producedAll = true;
    } catch (err) {
      this.fail(err instanceof Error ? err : new Error(String(err)));
    }
  }

  private async speak(gen: number, s: PageSentenceUnit): Promise<void> {
    let audio: Float32Array | null = null;
    let source: 'local' | 'cloud' = 'local';
    let degraded = false;

    if (this.opts.local) {
      try {
        audio = await this.synthesizeLocal(s.text);
      } catch {
        audio = null;
      }
    }
    if (gen !== this.generation || this.aborted) return;

    if (!audio && this.opts.cloud && this.opts.cloudFallback) {
      try {
        const r = await this.synthesizeCloud(s.text);
        audio = r.audio;
        degraded = r.degraded;
        source = 'cloud';
      } catch (err) {
        this.fail(err instanceof Error ? err : new Error(String(err)));
        return;
      }
    }
    if (gen !== this.generation || this.aborted) return;

    if (!audio) {
      this.fail(new Error(
        !this.opts.local
          ? tf('readAloud.noEngine')
          : this.opts.cloud
            ? tf('readAloud.localFailedCloudAvailable')
            : tf('readAloud.localFailedNoCloud'),
      ));
      return;
    }

    const raw = this.unit!.raw;
    const rawText = raw.slice(s.from, s.to);
    const endMs = (audio.length / this.opts.sampleRate) * 1000;
    this.order.push({ page: this.page, index: s.index, from: s.from, to: s.to });
    this.started = true;
    const sentence: Sentence = {
      text: rawText,
      audio,
      spans: [{ utf16Start: 0, utf16End: rawText.length, startMs: 0, endMs }],
      source,
      degraded,
      startOffset: s.from,
    };
    this.player.enqueue(sentence);
  }

  /** Concatenate the local engine's ≤60-char pieces into one sentence's audio. */
  private async synthesizeLocal(text: string): Promise<Float32Array> {
    const chunks: Float32Array[] = [];
    for await (const chunk of this.opts.local!.synthesize(text)) chunks.push(chunk.audio);
    return concat(chunks);
  }

  /** Concatenate the cloud's pieces (already at the sink's rate after decode). */
  private async synthesizeCloud(text: string): Promise<{ audio: Float32Array; degraded: boolean }> {
    const chunks = await this.opts.cloud!.synthesize(text, true);
    const parts: Float32Array[] = [];
    let degraded = false;
    for (const c of chunks) {
      parts.push(await this.opts.decode(c.audioBytes, c.format));
      degraded = degraded || c.degraded;
    }
    return { audio: concat(parts), degraded };
  }

  /** Drive the player forward; also fires `onPageEnd` once the page drains. */
  tick(): void {
    this.player.tick();
    if (this.pageEnded) return;
    if (
      this.producedAll &&
      !this.aborted &&
      this.started &&
      this.player.pending === 0 &&
      this.player.currentSentence === null
    ) {
      this.pageEnded = true;
      this.opts.onPageEnd(this.page);
    }
  }

  /** Report an error and stop producing; whatever already played keeps playing. */
  private fail(err: Error): void {
    this.aborted = true;
    this.player.error(err);
  }

  stop(): void {
    this.generation += 1;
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
