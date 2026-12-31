import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * DO-893 acceptance guard (TO). Folio ships the cofire analytics tag as the
 * single sanctioned exception to the "no external CDN" rule. These tests pin
 * the exact tag (URL, Folio-specific website id, `defer`, position before
 * `</body>`) and make sure the service worker never pre-caches or caches the
 * cross-origin analytics endpoint, so the offline-first behaviour cannot
 * silently regress when index.html or public/sw.js are edited later.
 */

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const ANALYTICS_SRC = 'https://tongji.cofire.cn/script.js';
const WEBSITE_ID = '01a2cd95-6ab3-708e-a055-b46f54bd9eed';

const indexHtml = readFileSync(`${ROOT}index.html`, 'utf8');
const swSource = readFileSync(`${ROOT}public/sw.js`, 'utf8');

describe('cofire analytics tag in index.html', () => {
  it('appears exactly once, verbatim, with defer and the Folio website id', () => {
    const expected =
      `<script defer src="${ANALYTICS_SRC}" data-website-id="${WEBSITE_ID}"></script>`;
    const occurrences = indexHtml.split(expected).length - 1;
    expect(occurrences).toBe(1);
  });

  it('is placed before </body>', () => {
    expect(indexHtml.indexOf(ANALYTICS_SRC)).toBeGreaterThan(-1);
    expect(indexHtml.indexOf(ANALYTICS_SRC)).toBeLessThan(indexHtml.indexOf('</body>'));
  });

  it('does not use the generic workspace website id', () => {
    expect(indexHtml).not.toContain('fdea9c74-ba21-4df3-b727-465603806881');
  });

  it('is the only third-party script (no extra trackers, fonts or beacons)', () => {
    const externalScripts = [
      ...indexHtml.matchAll(/<script[^>]*src="(https?:\/\/[^"]+)"/g),
    ].map((m) => m[1]);
    expect(externalScripts).toEqual([ANALYTICS_SRC]);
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
