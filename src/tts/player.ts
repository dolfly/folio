// Streaming playback of synthesized sentences. The engine produces one sentence
// at a time (never a whole chapter resident), the player schedules each on the
// audio sink the moment it arrives, and once a sentence has sounded it drops its
// samples so a long book holds only the one sentence currently playing. Pause
// slices the remaining samples and re-schedules them; highlight is driven by
// tick(), which the caller feeds from requestAnimationFrame in the browser and
// can feed from a fake clock in tests.

import { spanIndexAt, type TimingSpan } from './timeline';

export type PlaybackState = 'idle' | 'playing' | 'paused' | 'ended';

export type SentenceSource = 'local' | 'cloud';

export interface Sentence {
  /** The sentence text (for the highlight label and provenance). */
  text: string;
  /** PCM samples, Float32, at the sink's sample rate. */
  audio: Float32Array;
  /** Character spans within `text`, timed in milliseconds from the first sample. */
  spans: TimingSpan[];
  /** Which engine produced this sentence. */
  source: SentenceSource;
  /** True when a cloud fallback had to serve this sentence (content left the device). */
  degraded?: boolean;
  /** Absolute UTF-16 offset of `text` in the book (so highlight is global). */
  startOffset: number;
}

export interface PlaybackHandle {
  readonly durationSec: number;
  stop(): void;
}

/** The audio output + clock the player drives. WebAudio in the browser, a fake in tests. */
export interface Sink {
  readonly sampleRate: number;
  /** Seconds, on the sink's own clock (audio time). */
  readonly currentTime: number;
  /** Schedule `audio` to start at `when`; the returned handle must know its duration. */
  play(audio: Float32Array, when: number): PlaybackHandle;
}

export interface Highlight {
  sentence: number;
  text: string;
  charStart: number;
  charEnd: number;
  source: SentenceSource;
  degraded?: boolean;
}

type Listener<T> = (value: T) => void;

/** Seconds of lead the player gives a sentence before it should be heard. */
const LEAD = 0.05;

export class Player {
  readonly sink: Sink;

  private state: PlaybackState = 'idle';
  private queue: Sentence[] = [];
  private finished = false;
  private count = 0; // sentences enqueued so far (for Highlight.sentence)
  private current: { sentence: Sentence; handle: PlaybackHandle; originSec: number } | null = null;
  private pausedElapsed = 0;

  private onHighlight_: Listener<Highlight> | null = null;
  private onSentence_: Listener<Sentence> | null = null;
  private onState_: Listener<PlaybackState> | null = null;
  private onEnd_: Listener<void> | null = null;
  private onError_: Listener<Error> | null = null;

  constructor(sink: Sink) {
    this.sink = sink;
  }

  get playbackState(): PlaybackState {
    return this.state;
  }

  /** The sentence currently sounding (or about to), or null. */
  get currentSentence(): Sentence | null {
    return this.current?.sentence ?? null;
  }

  /** How many sentences are waiting to be scheduled. */
  get pending(): number {
    return this.queue.length;
  }

  /** Total unplayed audio ahead of the playhead, in seconds. */
  bufferedSec(): number {
    let sec = 0;
    for (const s of this.queue) sec += s.audio.length / this.sink.sampleRate;
    if (this.current) {
      const remaining = this.current.handle.durationSec - (this.sink.currentTime - this.current.originSec);
      sec += Math.max(0, remaining);
    }
    return sec;
  }

  onHighlight(cb: Listener<Highlight>) { this.onHighlight_ = cb; }
  onSentence(cb: Listener<Sentence>) { this.onSentence_ = cb; }
  onState(cb: Listener<PlaybackState>) { this.onState_ = cb; }
  onEnd(cb: Listener<void>) { this.onEnd_ = cb; }
  onError(cb: Listener<Error>) { this.onError_ = cb; }

  /** Emit an error to the registered listener (used by the orchestrator). */
  error(err: Error): void {
    this.onError_?.(err);
  }

  private waiters: Array<{ maxSec: number; resolve: () => void }> = [];

  /**
   * Resolve once no more than `maxSec` of audio is buffered ahead of the
   * playhead (or immediately if that is already the case). The producer calls
   * this to throttle itself so a fast synthesizer never queues a whole book.
   */
  whenBufferedBelow(maxSec: number): Promise<void> {
    if (this.bufferedSec() <= maxSec) return Promise.resolve();
    return new Promise((resolve) => {
      this.waiters.push({ maxSec, resolve });
    });
  }

  private notifyWaiters(): void {
    if (!this.waiters.length) return;
    const sec = this.bufferedSec();
    for (let i = this.waiters.length - 1; i >= 0; i--) {
      if (sec <= this.waiters[i].maxSec) {
        this.waiters[i].resolve();
        this.waiters.splice(i, 1);
      }
    }
  }

  private setState(s: PlaybackState) {
    if (this.state !== s) {
      this.state = s;
      this.onState_?.(s);
    }
  }

  /** Mark that no more sentences will be enqueued; ends when the queue drains. */
  finish(): void {
    this.finished = true;
    if (this.state === 'idle' && !this.queue.length) {
      this.setState('ended');
      this.onEnd_?.();
    }
  }

  /** Queue one more sentence; starts playing immediately if idle. */
  enqueue(sentence: Sentence): void {
    this.queue.push(sentence);
    if (this.state === 'idle') this.begin();
  }

  /** Pull the next sentence from the queue and schedule it. */
  private begin(): void {
    const sentence = this.queue.shift();
    if (!sentence) {
      this.current = null;
      if (this.finished) {
        this.setState('ended');
        this.onEnd_?.();
      } else {
        this.setState('idle');
      }
      return;
    }
    this.count += 1;
    // Skip a sentence whose audio is empty (a failed/empty TTS chunk): a real
    // sink would throw on createBuffer(…, 0, …). Treat it as already finished
    // and advance, so one bad segment neither crashes nor ends the book.
    if (sentence.audio.length === 0) {
      this.begin();
      return;
    }
    const when = this.sink.currentTime + LEAD;
    let handle: PlaybackHandle;
    try {
      handle = this.sink.play(sentence.audio, when);
    } catch (err) {
      this.onError_?.(err instanceof Error ? err : new Error(String(err)));
      this.setState('ended');
      return;
    }
    this.current = { sentence, handle, originSec: when };
    this.pausedElapsed = 0;
    this.onSentence_?.(sentence);
    this.setState('playing');
  }

  /** Advance the highlight cursor and move on when a sentence finishes. */
  tick(): void {
    if (this.state !== 'playing' || !this.current) {
      this.notifyWaiters();
      return;
    }
    const elapsed = this.sink.currentTime - this.current.originSec;
    const { sentence, handle } = this.current;
    if (elapsed >= handle.durationSec) {
      // Release the samples; only the sink holds them now.
      sentence.audio = new Float32Array(0);
      this.current = null;
      this.begin(); // begin() fires onEnd when nothing is left
      this.notifyWaiters();
      return;
    }
    if (elapsed < 0) {
      this.notifyWaiters();
      return;
    }
    if (this.onHighlight_) {
      const ms = elapsed * 1000;
      const idx = spanIndexAt(sentence.spans, ms);
      const span = idx >= 0 ? sentence.spans[idx] : null;
      this.onHighlight_({
        sentence: this.count,
        text: sentence.text,
        charStart: sentence.startOffset + (span?.utf16Start ?? 0),
        charEnd: sentence.startOffset + (span?.utf16End ?? 0),
        source: sentence.source,
        degraded: sentence.degraded,
      });
    }
    this.notifyWaiters();
  }

  pause(): void {
    if (this.state !== 'playing' || !this.current) return;
    this.pausedElapsed = this.sink.currentTime - this.current.originSec;
    this.current.handle.stop();
    this.setState('paused');
  }

  resume(): void {
    if (this.state !== 'paused' || !this.current) return;
    const { sentence } = this.current;
    const rate = this.sink.sampleRate;
    const offset = Math.max(0, Math.floor(this.pausedElapsed * rate));
    const remaining = sentence.audio.subarray(offset);
    if (remaining.length === 0) {
      // Paused at the very end: nothing left to sound — advance instead of
      // scheduling an empty buffer.
      this.current = null;
      this.begin();
      return;
    }
    const when = this.sink.currentTime + LEAD;
    let handle: PlaybackHandle;
    try {
      handle = this.sink.play(remaining, when);
    } catch (err) {
      this.onError_?.(err instanceof Error ? err : new Error(String(err)));
      this.setState('ended');
      return;
    }
    // originSec keeps `elapsed` continuous across the pause.
    this.current = { sentence, handle, originSec: when - this.pausedElapsed };
    this.setState('playing');
  }

  /** Stop now and drop everything; the caller (not `onEnd`) owns the reason. */
  stop(): void {
    this.current?.handle.stop();
    this.current = null;
    this.queue = [];
    this.finished = false;
    this.setState('idle');
    // Unblock any producer waiting on the buffer so it sees the abort flag.
    const waiters = this.waiters;
    this.waiters = [];
    for (const w of waiters) w.resolve();
  }
}
