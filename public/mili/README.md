# Bundled mili-tts assets

These files are the local text-to-speech engine assets for the folio read-aloud
feature. They are bundled into the folio static build (`public/` → `dist/`) so
the engine is served same-origin (no cross-origin fetch, no CORS) and remains
available offline after the first load.

## Provenance

| File | Source | SHA-256 |
| --- | --- | --- |
| `mili_web_simd128.js` | dolfly/mili-tts Release `v0.2.0-dolfly.1` | `c61402504039c6295fe2e887d42863b701ebcb4ca522adb4e28f2d4ae7993204` |
| `mili_web_simd128_bg.wasm` | dolfly/mili-tts Release `v0.2.0-dolfly.1` | `88695f6fea5c9b31e74913303135588be76f90e82ce0fa8ab5328c5f737bcfb2` |
| `mili_web_relaxed-simd.js` | dolfly/mili-tts Release `v0.2.0-dolfly.1` | `b7799de65178bf59cf0cefd92384f66ea4b22674a9ae9230f75bdb29c759d86f` |
| `mili_web_relaxed-simd_bg.wasm` | dolfly/mili-tts Release `v0.2.0-dolfly.1` | `e7cf277d6f3e65e6b8bd513823461e6c65f59873c1013c37fbc56a58eb5048d3` |
| `mili-yomi-zh-q4_1.gguf` | kevinzhow/mili-tts `71f78eee` (`mili-yomi-zh/`) | `fe32d8f5f578ffae197ff47a2e3851adc4b15ceafe1a2394245f40fe69d10a7d` |
| `mili-tts-zh-suqing-q8_0.gguf` | kevinzhow/mili-tts `71f78eee` (`mili-tts-zh/`) | `37d2f9f1754fe12b677038dc17d2cbfef2ca4c29d0d1af244312efb31af5c8f0` |

The wasm/glue SHA-256 values match the `checksums.sha256` published on the
`dolfly/mili-tts` `v0.2.0-dolfly.1` Release; the weights are pinned to the
upstream revision the release was built against.

## License

mili-tts is Apache-2.0. These assets are redistributed unchanged under that
license; generated audio is not redistributed (upstream issue #24). See the
repository `COPYRIGHT` and `LICENSE` files.
