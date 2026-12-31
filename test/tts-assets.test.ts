import { describe, expect, it } from 'vitest';
import { defaultMiliAssets, supportsRelaxedSimd } from '@/tts/assets';

// DO-843 regression: the local mili engine used to fetch its wasm/glue from
// dolfly/mili-tts GitHub Releases and its weights from huggingface.co. GitHub
// Release assets do not send Access-Control-Allow-Origin, so the browser
// blocked the fetch (CORS) and read-aloud never started. The engine assets are
// now bundled under public/mili and served same-origin; these tests pin that.

describe('defaultMiliAssets', () => {
  it('serves every engine asset from the bundled same-origin path', () => {
    const a = defaultMiliAssets();
    for (const url of [a.glueUrl, a.wasmUrl, a.yomiUrl, a.voiceUrl]) {
      // Same-origin (relative) URL, never an absolute cross-origin URL.
      expect(url).not.toMatch(/^https?:\/\//);
      expect(url).toContain('/mili/');
    }
  });

  it('references the two bundled wasm variants by capability', () => {
    const a = defaultMiliAssets();
    const variant = supportsRelaxedSimd() ? 'relaxed-simd' : 'simd128';
    expect(a.glueUrl.endsWith(`mili_web_${variant}.js`)).toBe(true);
    expect(a.wasmUrl.endsWith(`mili_web_${variant}_bg.wasm`)).toBe(true);
  });

  it('pins the bundled prosody and voice weights', () => {
    const a = defaultMiliAssets();
    expect(a.yomiUrl.endsWith('mili-yomi-zh-q4_1.gguf')).toBe(true);
    expect(a.voiceUrl.endsWith('mili-tts-zh-suqing-q8_0.gguf')).toBe(true);
  });
});

describe('supportsRelaxedSimd', () => {
  it('returns a boolean without throwing', () => {
    expect(typeof supportsRelaxedSimd()).toBe('boolean');
  });
});
