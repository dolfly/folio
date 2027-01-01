// The WebAudio implementation of the player's Sink interface.

import type { PlaybackHandle, Sink } from './player';

export class WebAudioSink implements Sink {
  readonly ctx: AudioContext;

  constructor() {
    this.ctx = new AudioContext();
  }

  get sampleRate(): number {
    return this.ctx.sampleRate;
  }

  get currentTime(): number {
    return this.ctx.currentTime;
  }

  play(audio: Float32Array, when: number): PlaybackHandle {
    // A 0-frame segment (an empty or failed TTS chunk) must not reach
    // createBuffer, which throws on a zero length (DO-886 D1). Return a
    // zero-duration handle so the player advances without an error.
    if (audio.length === 0) return { durationSec: 0, stop: () => {} };
    const buffer = this.ctx.createBuffer(1, audio.length, this.ctx.sampleRate);
    buffer.getChannelData(0).set(audio);
    const source = this.ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(this.ctx.destination);
    source.start(when);
    return {
      durationSec: buffer.duration,
      stop: () => {
        try {
          source.stop();
        } catch {
          /* already stopped */
        }
      },
    };
  }

  async resume(): Promise<void> {
    await this.ctx.resume();
  }

  async close(): Promise<void> {
    await this.ctx.close();
  }
}
