import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * DO-893 acceptance guard (TO). Folio ships the cofire analytics tag as the
 * single sanctioned exception to the "no external CDN" rule. These tests pin
 * the exact tags (URL, Folio-specific website id, `defer`, position before
 * `</body>`) and make sure the service worker never pre-caches or caches the
 * cross-origin analytics endpoint, so the offline-first behaviour cannot
 * silently regress when index.html or public/sw.js are edited later.
 *
 * The analytics pair is: the page-view tracker (`script.js`) and the session
 * recorder (`recorder.js`) — both are required and must be kept together.
 */

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const ANALYTICS_SRC = 'https://tongji.cofire.cn/script.js';
const RECORDER_SRC = 'https://tongji.cofire.cn/recorder.js';
const WEBSITE_ID = '01a2cd95-6ab3-708e-a055-b46f54bd9eed';

const indexHtml = readFileSync(`${ROOT}index.html`, 'utf8');
const swSource = readFileSync(`${ROOT}public/sw.js`, 'utf8');

describe('cofire analytics tags in index.html', () => {
  it('ships the tracker and the recorder exactly once each, verbatim, with defer and the Folio website id', () => {
    for (const src of [ANALYTICS_SRC, RECORDER_SRC]) {
      const expected = `<script defer src="${src}" data-website-id="${WEBSITE_ID}"></script>`;
      expect(indexHtml.split(expected).length - 1).toBe(1);
    }
  });

  it('places both tags before </body>', () => {
    for (const src of [ANALYTICS_SRC, RECORDER_SRC]) {
      expect(indexHtml.indexOf(src)).toBeGreaterThan(-1);
      expect(indexHtml.indexOf(src)).toBeLessThan(indexHtml.indexOf('</body>'));
    }
  });

  it('does not use the generic workspace website id', () => {
    expect(indexHtml).not.toContain('fdea9c74-ba21-4df3-b727-465603806881');
  });

  it('ships only these two third-party scripts (tracker + recorder, no extra trackers, fonts or beacons)', () => {
    const externalScripts = [
      ...indexHtml.matchAll(/<script[^>]*src="(https?:\/\/[^"]+)"/g),
    ].map((m) => m[1]);
    expect(externalScripts).toEqual([ANALYTICS_SRC, RECORDER_SRC]);
  });
});

describe('service worker keeps analytics out of the cache', () => {
  it('never references the analytics host', () => {
    expect(swSource).not.toContain('tongji.cofire.cn');
  });

  it('passes cross-origin requests through to the network', () => {
    expect(swSource).toContain('url.origin !== self.location.origin');
  });

  it('pre-caches only same-origin core assets', () => {
    const coreMatch = swSource.match(/const CORE = \[([^\]]*)\]/);
    expect(coreMatch).not.toBeNull();
    expect(coreMatch![1]).not.toContain('http');
  });
});
