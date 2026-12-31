// The pinned model assets for the local mili engine. The wasm and glue are the
// DO-847 release (dolfly/mili-tts v0.2.0-dolfly.1); the weights are the
// upstream kevinzhow/mili-tts revision the release was built against
// (Apache-2.0, redistributable). Every URL can be overridden with a VITE_MILI_*
// variable so a deployment can self-host the ~7 MB of weights (recommended for
// guaranteed offline availability; the reader also caches them via the Cache
// API on first download).

import type { MiliAssets } from './mili';

const RELEASE = 'https://github.com/dolfly/mili-tts/releases/download/v0.2.0-dolfly.1';
const WEIGHTS = 'https://huggingface.co/kevinzhow/mili-tts/resolve/71f78eee0a7c6c8b4baec279e146149ae69ad8e4';

const env = import.meta.env;

/** One relaxed-SIMD instruction; valid only where the browser has relaxed SIMD. */
const RELAXED = new Uint8Array([
  0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 15, 1, 13, 0,
  65, 1, 253, 15, 65, 2, 253, 15, 253, 128, 2, 11,
]);

export function supportsRelaxedSimd(): boolean {
  try {
    return WebAssembly.validate(RELAXED);
  } catch {
    return false;
  }
}

/** The asset URLs for this browser (SIMD variant chosen by capability). */
export function defaultMiliAssets(): MiliAssets {
  const variant = supportsRelaxedSimd() ? 'relaxed-simd' : 'simd128';
  return {
    glueUrl: env.VITE_MILI_GLUE_URL ?? `${RELEASE}/mili_web_${variant}.js`,
    wasmUrl: env.VITE_MILI_WASM_URL ?? `${RELEASE}/mili_web_${variant}_bg.wasm`,
    yomiUrl: env.VITE_MILI_YOMI_URL ?? `${WEIGHTS}/mili-yomi-zh/mili-yomi-zh-q4_1.gguf`,
    voiceUrl: env.VITE_MILI_VOICE_URL ?? `${WEIGHTS}/mili-tts-zh/mili-tts-zh-suqing-q8_0.gguf`,
  };
}
