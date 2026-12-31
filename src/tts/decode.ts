// Decode the cloud engine's encoded audio (WAV or MP3) into the PCM Float32
// samples the player expects. Browser-only: uses AudioContext.decodeAudioData,
// which handles both formats the server returns (audio/wav, audio/mpeg).

/**
 * Default decoder. Creates an AudioContext on first use (allowed by the browser
 * only after a user gesture, which read-aloud always starts from).
 */
export async function decodeAudio(bytes: Uint8Array, context?: AudioContext): Promise<Float32Array> {
  const ctx = context ?? new AudioContext();
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  const audio = await ctx.decodeAudioData(buffer);
  // Downmix to mono if needed (the player and mili both use mono Float32).
  const channel = audio.getChannelData(0);
  if (audio.numberOfChannels === 1) return channel.slice();
  const out = new Float32Array(audio.length);
  for (let c = 0; c < audio.numberOfChannels; c++) {
    const ch = audio.getChannelData(c);
    for (let i = 0; i < out.length; i++) out[i] += ch[i];
  }
  for (let i = 0; i < out.length; i++) out[i] /= audio.numberOfChannels;
  return out;
}
