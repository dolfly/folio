"""DO-891 TO e2e: dictionary (lexicon) + catalogue regression on the PR #43 build.

Scenarios:
  A. boot smoke: app loads, no uncaught errors, dict button present (desktop + narrow)
  B. dictionaries panel: external index loads, rows render
  C. catalogue regression: 'iliad' search returns rows from bundled lists
  D. dictionary word lookup (lazy-load path): type 'ami', pick w-fr, words index
     + volume download, lexicon opens at the entry
  E. full-text search inside the standalone dictionary (search-worker in browser)
  F. offline reload via the service worker

Run: python3 .pi/skills/webapp-testing/scripts/with_server.py --server "npx vite preview --port 4173 --strictPort" --port 4173 -- python3 test/e2e/do891-dict-search.py
(needs `npm run build` first; the dictionary host and catalogue assets are fetched live)
"""
import json, sys, time
from playwright.sync_api import sync_playwright

BASE = 'http://localhost:4173'
results = []

def record(name, ok, detail=''):
    results.append((name, ok, detail))
    print(f"{'PASS' if ok else 'FAIL'}  {name}  {detail}", flush=True)

def benign(msg):
    t = msg.text
    return ('ERR_CONNECTION_REFUSED' in t or '/api/' in t or 'Failed to fetch' in t
            or 'fetch' in t.lower() and '404' in t or 'subjects' in t or 'AbortError' in t)

def new_page(browser, width=1280, height=800):
    page = browser.new_page(viewport={'width': width, 'height': height})
    page._errors, page._console_errors = [], []
    page.on('pageerror', lambda e: page._errors.append(str(e)))
    page.on('console', lambda m: page._console_errors.append(m.text) if m.type == 'error' and not benign(m) else None)
    return page

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)

    # ---- A: boot smoke (desktop) -------------------------------------------
    page = new_page(browser)
    page.goto(BASE, wait_until='networkidle')
    page.wait_for_timeout(2500)
    dict_btn = page.locator('#dict-btn')
    record('A1 boot: #dict-btn visible', dict_btn.is_visible())
    record('A2 boot: WebGL canvas rendering', page.locator('canvas').count() > 0)
    record('A3 boot: no uncaught errors', not page._errors, '; '.join(page._errors[:3]))
    record('A4 boot: no unexpected console errors', not page._console_errors, '; '.join(page._console_errors[:3]))
    page.screenshot(path='/tmp/do891-a-boot.png')

    # ---- B: dictionaries panel ---------------------------------------------
    dict_btn.click()
    page.wait_for_selector('#f-dict', state='visible', timeout=5000)
    try:
        page.wait_for_selector('button[data-dict]', state='attached', timeout=20000)
        rows = page.locator('button[data-dict]')
        record('B1 dict panel: index.json rows render', rows.count() > 10, f'{rows.count()} dictionaries')
    except Exception as e:
        record('B1 dict panel: index.json rows render', False, str(e)[:200])
    page.screenshot(path='/tmp/do891-b-dicts.png')
    page.locator('#panel-close').click()  # close the panel (it overlays the bar buttons)
    page.wait_for_timeout(600)

    # ---- C: catalogue regression -------------------------------------------
    page.locator('#add-btn').click()
    page.wait_for_selector('#add-catalogue', state='visible', timeout=5000)
    page.locator('#add-catalogue').click()
    page.wait_for_selector('#f-cat', state='visible', timeout=5000)
    page.locator('#f-cat').fill('iliad')
    try:
        page.wait_for_function("document.querySelector('.found') && document.querySelector('.found').textContent.includes('Iliad')", timeout=15000)
        found = page.locator('.found').text_content()
        record('C1 catalogue: iliad search finds rows', True, found.strip()[:120].replace('\n', ' '))
    except Exception as e:
        record('C1 catalogue: iliad search finds rows', False, str(e)[:200])
    record('C2 catalogue: no uncaught errors so far', not page._errors, '; '.join(page._errors[:3]))
    page.screenshot(path='/tmp/do891-c-catalogue.png')
    page.locator('#panel-close').click()
    page.wait_for_timeout(600)
    dict_btn.click()  # reopen dict panel
    page.wait_for_selector('#f-dict', state='visible', timeout=5000)

    # ---- D: word lookup, lazy-load path (w-fr, 'ami') ------------------------
    # (typing a word that matches no dictionary name offers only the top-6
    # likeliest dictionaries; find w-fr by name instead — the same fetch path)
    page.locator('#f-dict').fill('french')
    page.wait_for_timeout(900)
    row = page.locator('button[data-dict="w-fr"]')
    record('D1 w-fr row found by name', row.count() > 0, f'{row.count()} row(s)')
    if row.count():
        row.first.click()  # starts bring(): words index + both volumes, with the progress ring
        try:
            page.wait_for_selector('li.has:has(button[data-dict="w-fr"])', timeout=300000)
            record('D1b w-fr downloaded and kept (IndexedDB)', True)
            page.locator('#f-dict').fill('ami')
            page.wait_for_selector('button[data-at]', timeout=30000)
            hits = page.locator('button[data-at]')
            record('D1c begins(): words starting with ami', hits.count() > 0, f'{hits.count()} hit(s), first: ' + hits.first.text_content().strip()[:40])
            hits.first.click()  # consult: open the dictionary at the entry
        except Exception as e:
            record('D1b w-fr downloaded and kept (IndexedDB)', False, str(e)[:200])
        try:
            page.wait_for_selector('body[data-consult]', timeout=180000)
            record('D2 lexicon opens alone at the entry', True)
            name = page.locator('#bar-name').text_content()
            record('D3 bar shows the dictionary', bool(name and name.strip()), (name or '').strip())
            page.wait_for_timeout(5000)  # the volume's pages have to be there, not a placeholder
            toast = (page.locator('#toast').text_content() or '').strip()
            record('D3b no pdfMissing toast (volume opens)', 'missing' not in toast, toast[:80])
            gone = [e for e in page._console_errors if 'missing' in e.lower()]
            record('D3c no pdfMissing console error', not gone, '; '.join(gone[:2]))
        except Exception as e:
            record('D2 lexicon opens alone at the entry', False, str(e)[:200])
            record('D3 bar shows the dictionary', False, 'not reached')
        page.screenshot(path='/tmp/do891-d-lexicon.png')

        # ---- E: full-text search inside the standalone dictionary ----------
        try:
            page.mouse.move(640, 40)  # wake the auto-hidden reading chrome (clientY < 80 pokes it)
            page.wait_for_timeout(800)
            box = page.locator('#find-btn').bounding_box()
            page.mouse.click(box['x'] + box['width'] / 2, box['y'] + box['height'] / 2)  # raw CDP click: locator actionability hangs on this rAF-heavy page
            page.wait_for_selector('#f-q', state='visible', timeout=5000)
            page.locator('#f-q').fill('amitié')
            page.wait_for_selector('#f-finds:not([hidden])', timeout=180000)
            page.wait_for_function("document.querySelector('#f-finds') && document.querySelector('#f-finds').querySelector('button,li')", timeout=60000)
            hits = page.locator('#f-finds').text_content()
            record('E1 dict full-text search returns hits', True, hits.strip()[:120].replace('\n', ' '))
            page.keyboard.press('Enter')  # jump to the first hit
            page.wait_for_timeout(1500)
            record('E2 jump to hit: no uncaught errors', not page._errors, '; '.join(page._errors[:3]))
            page.screenshot(path='/tmp/do891-e-search.png')
        except Exception as e:
            record('E1 dict full-text search returns hits', False, str(e)[:200])
    record('D4 whole flow: no unexpected console errors', not page._console_errors, '; '.join(page._console_errors[:3]))

    # ---- A5: narrow viewport ------------------------------------------------
    mob = new_page(browser, 390, 844)
    mob.goto(BASE, wait_until='networkidle')
    mob.wait_for_timeout(2500)
    record('A5 narrow (390px): boots, #dict-btn present', mob.locator('#dict-btn').count() > 0 and not mob._errors, '; '.join(mob._errors[:3]))
    mob.screenshot(path='/tmp/do891-f-narrow.png')

    # ---- F: offline via the service worker ----------------------------------
    try:
        page.evaluate("navigator.serviceWorker.ready")
        page.reload(wait_until='networkidle')  # a controlled load: now the SW cache holds the app shell
        page.wait_for_timeout(2000)
        page.context.set_offline(True)
        page.reload(wait_until='domcontentloaded')
        page.wait_for_timeout(3000)
        ok = page.locator('#dict-btn').count() > 0
        record('F1 offline reload: app shell served from SW', ok)
        record('F2 offline reload: no uncaught errors', not page._errors, '; '.join(page._errors[:3]))
        page.screenshot(path='/tmp/do891-g-offline.png')
        page.context.set_offline(False)
    except Exception as e:
        record('F1 offline reload: app shell served from SW', False, str(e)[:200])

    browser.close()

fails = [r for r in results if not r[1]]
print(f"\n{len(results) - len(fails)}/{len(results)} passed")
sys.exit(1 if fails else 0)
