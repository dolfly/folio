"""DO-891 scenario G: reading-path regression + beside-book dictionary lookup.

Import a small French PDF, open it, flip pages, pick a word, look it up in the
downloaded w-fr dictionary — the lexicon opens beside the book (same volume
open path as the standalone consult, with alone=false).

Run: python3 .pi/skills/webapp-testing/scripts/with_server.py --server "npx vite preview --port 4173 --strictPort" --port 4173 -- python3 test/e2e/do891-beside-lookup.py
(needs `npm run build` first; the dictionary host and catalogue assets are fetched live)
"""
import sys
from playwright.sync_api import sync_playwright

BASE = 'http://localhost:4173'
results = []

def record(name, ok, detail=''):
    results.append((name, ok, detail))
    print(f"{'PASS' if ok else 'FAIL'}  {name}  {detail}", flush=True)

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={'width': 800, 'height': 600})  # smaller: software-GL frames are ~2s in headless
    errors, console_err = [], []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.on('console', lambda m: console_err.append(m.text) if m.type == 'error' and 'ERR_CONNECTION_REFUSED' not in m.text and '/api/' not in m.text else None)
    page.goto(BASE, wait_until='networkidle')
    page.wait_for_timeout(2000)
    page.evaluate("window.folio.timeScale = 3")  # headless software GL: ~2s/frame; dt is capped at 50ms before scaling

    # import the book
    page.locator('#file-input').set_input_files('/tmp/do891-book.pdf')
    try:
        page.wait_for_function("!document.getElementById('now-btn').disabled", timeout=60000)
        record('G1 PDF import: shelf gains the book', True)
    except Exception as e:
        record('G1 PDF import: shelf gains the book', False, str(e)[:200])

    # open it: index row selects it on the shelf, a tap on the face-out book opens it
    page.locator('#now-btn').click()
    page.wait_for_selector('#panel button[data-id]', timeout=10000)
    page.locator('#panel button[data-id]').first.click()
    page.wait_for_timeout(2500)  # shelf turns the book face-out
    opened = False
    for (x, y) in [(400, 300), (400, 330), (400, 270)]:
        page.mouse.click(x, y)
        page.wait_for_timeout(2500)
        if page.locator('body[data-mode="reading"]').count():
            opened = True
            break
    record('G2 book opens (reading mode)', opened)
    try:
        page.wait_for_function("window.folio.reader.phase === 'reading'", timeout=240000)
    except Exception:
        pass
    page.wait_for_timeout(8000)  # pages + text layer settle
    page.screenshot(path='/tmp/do891-g-open.png')

    # flip a page both ways: the reading path must not regress
    page.keyboard.press('ArrowRight')
    page.wait_for_timeout(1500)
    page.keyboard.press('ArrowLeft')
    page.wait_for_timeout(1500)
    record('G3 page flip: no uncaught errors', not errors, '; '.join(errors[:3]))

    # pick the standalone word "ami": compute its exact screen spot from the app's own text model
    page.evaluate("window.folio.reader.text.words(window.folio.reader.pageHere())")  # warm the page's words
    page.wait_for_timeout(3000)
    spot = page.evaluate("""() => {
      const r = window.folio.reader;
      const n = r.pageHere();
      const t = r.text && r.text.words(n);
      if (!t) return { err: 'no text' };
      const k = t.str.toLowerCase().indexOf(' ami ');
      if (k < 0) return { err: 'no standalone ami', str: t.str.slice(0, 140) };
      const i = k + 2;
      const line = t.lines.find((l) => i >= l.a && i < l.b);
      const u = (t.xs[i] + t.xe[i]) / 2;
      const v = (line.y0 + line.y1) / 2;
      return { px: r.pagePx(n, u, v), word: t.str.slice(k, k + 12) };
    }""")
    picked = False
    if spot and spot.get('px'):
        x, y = spot['px']
        page.mouse.move(x, y)
        page.mouse.down()
        page.wait_for_timeout(900)  # HOLD=420ms, still within 9px
        page.mouse.up()
        page.wait_for_timeout(600)
        picked = bool(page.locator('#picked:not([hidden])').count())
    record('G4 word pick on the page', picked, str(spot)[:100])
    page.screenshot(path='/tmp/do891-g-picked.png')

    if picked:
        btn = page.locator('#picked [data-act="lexicon"]')
        shown = btn.count() and not btn.evaluate('(b) => b.hidden')
        record('G5 picked bar offers the dictionary', bool(shown))
        if shown:
            # bring w-fr here first (the lookup itself fetches it otherwise — slower but same path)
            box = btn.bounding_box()
            page.mouse.click(box['x'] + box['width'] / 2, box['y'] + box['height'] / 2)
            page.wait_for_timeout(12000)  # fetch words+volume on first lookup, then open beside
            toast = (page.locator('#toast').text_content() or '').strip()
            gone = [e for e in console_err if 'missing' in e.lower()]
            still = page.locator('#picked:not([hidden])').count() == 0
            record('G6 beside-book lookup: opens without pdfMissing', 'missing' not in toast and not gone, toast[:80])
            record('G7 picked bar closes after the lookup', still)
            page.screenshot(path='/tmp/do891-g-beside.png')
    record('G8 whole flow: no uncaught errors', not errors, '; '.join(errors[:3]))
    browser.close()

fails = [r for r in results if not r[1]]
print(f"\n{len(results) - len(fails)}/{len(results)} passed")
sys.exit(1 if fails else 0)
