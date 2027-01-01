#!/usr/bin/env python3
"""DO-881 regression: prefetch cancel must not surface as a failure warning.

Scenario (acceptance #2): a large image-based PDF is cold-opened (deep link), then
turned rapidly several times under CPU throttling so the render queue backs up and
`prefetchSpread -> renderQueue.cancelWhere` actually fires on queued page renders.

Assertions:
  1. No console warning/error containing 'cancelled' (the requestPage catch must
     silently exempt it, like 'stale').
  2. No console.error / pageerror at all.
  3. After turning settles, both pages of the visible spread have textures
     (cancelled pages are re-requested and render normally).
  4. No page record carries a failure count (cancelled no longer bumps rec.fails).

Run:  python3 test/e2e/cancel_race.py            (against FOLIO_E2E_BASE, default :8901)
Exit code 0 = pass. Generates fixtures/big-images.pdf at runtime (not committed).
"""
import json, os, sys, time

from playwright.sync_api import sync_playwright

BASE = os.environ.get('FOLIO_E2E_BASE', 'http://localhost:8901')
HERE = os.path.dirname(os.path.abspath(__file__))
FIX = os.path.join(HERE, 'fixtures')
ROUNDS = int(os.environ.get('CANCEL_RACE_ROUNDS', '3'))
THROTTLE = float(os.environ.get('CANCEL_RACE_THROTTLE', '6'))
TURNS = int(os.environ.get('CANCEL_RACE_TURNS', '6'))


def make_big_image_pdf(path, pages=24, w=1400, h=2000):
    """A photo-book-like PDF: every page one large JPEG (heavy decode/render)."""
    import numpy as np
    from PIL import Image
    rng = np.random.default_rng(881)
    imgs = []
    for _ in range(pages):
        # gradient + grain: compresses like a real scan/photo (large, non-trivial)
        c1 = rng.uniform(40, 215, size=(3,))
        c2 = rng.uniform(40, 215, size=(3,))
        t = np.linspace(0.0, 1.0, h, dtype=np.float32)[:, None, None]
        grad = c1[None, None, :] * (1 - t) + c2[None, None, :] * t
        noise = rng.integers(-18, 19, size=(h, w, 3))
        arr = np.clip(grad + noise, 0, 255).astype(np.uint8)
        imgs.append(Image.fromarray(arr, 'RGB'))
    imgs[0].save(path, 'PDF', save_all=True, append_images=imgs[1:], resolution=150.0, quality=72)
    return os.path.getsize(path)


def wait_phase(page, phase, timeout=240):
    end = time.time() + timeout
    while time.time() < end:
        try:
            ph = page.evaluate("() => window.folio.reader.isOpen ? window.folio.reader.phase : 'closed'")
            if ph == phase:
                return True
        except Exception:
            pass
        page.wait_for_timeout(1000)
    return False


def spread(page):
    return page.evaluate("""() => {
      const r = window.folio.reader;
      const sp = r.spreadPages();
      const rec = (n) => { const x = r.pages.get(n); return x ? { tex: !!x.tex, fails: x.fails || 0, pending: x.pending } : null; };
      return { left: sp.left, right: sp.right, leftRec: rec(sp.left), rightRec: rec(sp.right), s: r.s };
    }""")


def fail_counts(page):
    return page.evaluate("""() => {
      const out = [];
      for (const [n, rec] of window.folio.reader.pages) if (rec.fails) out.push({ n, fails: rec.fails });
      return out;
    }""")


def run_round(pw, rnd):
    os.makedirs(FIX, exist_ok=True)
    npages = int(os.environ.get('CANCEL_RACE_PAGES', '60'))
    pdf = os.path.join(FIX, f'big-images-{npages}p.pdf')
    if not os.path.exists(pdf):
        size = make_big_image_pdf(pdf, pages=npages)
        print(f'[fixture] {os.path.basename(pdf)} {size/1e6:.1f} MB', flush=True)

    browser = pw.chromium.launch(headless=True, args=['--use-gl=swiftshader', '--enable-unsafe-swiftshader'])
    ctx = browser.new_context(viewport={'width': 1400, 'height': 900})
    page = ctx.new_page()
    cdp = ctx.new_cdp_session(page)  # throttled after import: parsing a big PDF is slow enough already

    cancelled_hits, errors = [], []
    page.on('pageerror', lambda e: errors.append('pageerror: ' + str(e)[:300]))
    def on_console(m):
        # console.warn('page', n, err) arrives as 'page N JSHandle@error': resolve arg values too
        texts = [m.text]
        for a in m.args:
            try:
                texts.append(str(a.evaluate('(e) => (e && e.message) ? e.message : String(e)')))
            except Exception:
                pass
        joined = ' | '.join(texts)
        if 'cancelled' in joined.lower():
            cancelled_hits.append(f'{m.type}: {joined[:200]}')
        if m.type == 'error':
            errors.append('console.error: ' + joined[:200])
    page.on('console', on_console)

    result = {'round': rnd}
    try:
        page.goto(BASE + '/', wait_until='networkidle', timeout=120000)
        page.set_input_files('#file-input', pdf)
        book_id = None
        end = time.time() + 240
        while time.time() < end:
            rows = page.evaluate("""async () => {
              const db = await new Promise((res, rej) => { const q = indexedDB.open('folio-library'); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
              if (!db.objectStoreNames.contains('books')) return [];
              return await new Promise((res) => { const tx = db.transaction('books').objectStore('books').getAll(); tx.onsuccess = () => res(tx.result.map(b => ({ id: b.id, fileName: b.fileName, pages: b.pages }))); });
            }""")
            hit = [b for b in rows if (b.get('fileName') or '').endswith(os.path.basename(pdf))]
            if hit:
                book_id = hit[0]['id']
                break
            page.wait_for_timeout(1000)
        if not book_id:
            result['ok'] = False
            result['why'] = 'import timed out'
            return result

        # instrument the exact boundary the fix guards: count renderPage rejections by message
        # (proves cancelWhere really fired, so 'no cancelled warn' is not vacuous)
        page.evaluate("""() => {
          const r = window.folio.reader;
          window.__rej = {};
          window.__rejDetail = [];
          const orig = r.renderPage.bind(r);
          r.renderPage = (n, pri, h, opts) => orig(n, pri, h, opts).then(
            (c) => c,
            (e) => {
              const m = (e && e.message) || String(e);
              window.__rej[m] = (window.__rej[m] || 0) + 1;
              window.__rejDetail.push({ n, pri, ahead: !!(opts && opts.ahead), m });
              throw e;
            }
          );
        }""")

        # throttle now: slow renders so the prefetch queue backs up and cancelWhere really fires
        cdp.send('Emulation.setCPUThrottlingRate', {'rate': THROTTLE})

        # cold open of the book via in-SPA hash navigation (no reload: keeps the instrumentation):
        # open -> refreshAllLeafTextures -> finishFlights -> onSpreadChanged -> prefetchSpread -> cancelWhere
        page.evaluate("(id) => { location.hash = '#/book/' + id; }", book_id)
        ok = wait_phase(page, 'reading', timeout=300)
        result['opened'] = ok
        if not ok:
            result['ok'] = False
            result['why'] = 'never reached reading phase'
            return result
        result['spread_after_open'] = spread(page)

        # rapid consecutive turns: click next as soon as the reader takes input again
        turns = []
        for i in range(TURNS):
            before = page.evaluate("() => window.folio.reader.s")
            # el.click(): same handler as a tap, but immune to main-thread stalls under throttling
            page.evaluate("() => document.getElementById('rb-next').click()")
            moved = False
            end = time.time() + 120
            while time.time() < end:
                page.wait_for_timeout(500)
                try:
                    now = page.evaluate("() => ({ s: window.folio.reader.s, ph: window.folio.reader.phase })")
                except Exception:
                    continue
                if now['s'] != before and now['ph'] == 'reading':
                    moved = True
                    break
            turns.append(moved)
            print(f'  turn {i + 1}: {"ok" if moved else "STUCK"} (s {before} -> {now["s"]})', flush=True)
            if not moved:
                break
        result['turns'] = turns

        # let the final spread finish rendering, then verify textures are really there
        end = time.time() + 240
        final = spread(page)
        while time.time() < end:
            final = spread(page)
            lt = (final['leftRec'] or {}).get('tex')
            rt = (final['rightRec'] or {}).get('tex') if final['right'] else True
            if lt and rt:
                break
            page.wait_for_timeout(1000)
        result['final_spread'] = final
        result['fail_counts'] = fail_counts(page)
        result['rejections'] = page.evaluate("() => window.__rej || {}")
        result['rejection_detail'] = page.evaluate("() => (window.__rejDetail || []).slice(0, 20)")

        lt = (final['leftRec'] or {}).get('tex')
        rt = (final['rightRec'] or {}).get('tex') if final['right'] else True
        result['ok'] = (not cancelled_hits and not errors and all(turns) and bool(lt) and bool(rt)
                        and not result['fail_counts'])
        result['cancelled_hits'] = cancelled_hits
        result['errors'] = errors[:5]
        return result
    finally:
        browser.close()


def main():
    results = []
    with sync_playwright() as pw:
        for r in range(1, ROUNDS + 1):
            res = run_round(pw, r)
            results.append(res)
            print(f"[round {r}] ok={res.get('ok')} turns={res.get('turns')} "
                  f"cancelled_hits={len(res.get('cancelled_hits', []))} errors={len(res.get('errors', []))} "
                  f"fails={res.get('fail_counts')} rejections={res.get('rejections')} detail={res.get('rejection_detail')}", flush=True)
            if res.get('cancelled_hits'):
                print('  cancelled: ' + json.dumps(res['cancelled_hits'][:3]), flush=True)
            if res.get('errors'):
                print('  errors: ' + json.dumps(res['errors'][:3]), flush=True)
            if res.get('why'):
                print('  why: ' + res['why'], flush=True)
    out = os.path.join(HERE, 'cancel-race-results.json')
    with open(out, 'w') as f:
        json.dump(results, f, indent=2)
    ok = all(r.get('ok') for r in results)
    print(f"cancel_race: {'PASS' if ok else 'FAIL'} ({sum(1 for r in results if r.get('ok'))}/{len(results)} rounds) -> {out}")
    sys.exit(0 if ok else 1)


if __name__ == '__main__':
    main()
