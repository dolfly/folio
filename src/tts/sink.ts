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
