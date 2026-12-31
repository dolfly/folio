// Linear resampling to bring the local engine's 24 kHz samples (or a decoded
// cloud file at its own rate) onto the AudioContext's sample rate. Simple and
// inaudible for speech; the highlight timings are in milliseconds and do not
// depend on the sample rate.

export function resample(input: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate) return input;
  const ratio = fromRate / toRate;
  const outLen = Math.max(0, Math.round(input.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const a = Math.floor(pos);
    const b = Math.min(a + 1, input.length - 1);
    const frac = pos - a;
    out[i] = input[a] * (1 - frac) + input[b] * frac;
  }
  return out;
}
