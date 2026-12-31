// The pinned model assets for the local mili engine. The wasm and glue are the
// DO-847 release (dolfly/mili-tts v0.2.0-dolfly.1); the weights are the
// upstream kevinzhow/mili-tts revision the release was built against
// (Apache-2.0, redistributable).
//
// All six assets are bundled under public/mili and served same-origin with the
// app, so the local engine needs no cross-origin fetch (GitHub Release assets
// do not send `Access-Control-Allow-Origin`, which blocked the engine in the
// browser) and keeps read-aloud working offline after the first load (the
// reader caches them via the Cache API). Every URL can still be overridden
// with a VITE_MILI_* variable for a deployment that hosts the models
// elsewhere.

import type { MiliAssets } from './mili';

const env = import.meta.env;
const base = import.meta.env.BASE_URL + 'mili/';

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
    glueUrl: env.VITE_MILI_GLUE_URL ?? `${base}mili_web_${variant}.js`,
    wasmUrl: env.VITE_MILI_WASM_URL ?? `${base}mili_web_${variant}_bg.wasm`,
    yomiUrl: env.VITE_MILI_YOMI_URL ?? `${base}mili-yomi-zh-q4_1.gguf`,
    voiceUrl: env.VITE_MILI_VOICE_URL ?? `${base}mili-tts-zh-suqing-q8_0.gguf`,
  };
}
