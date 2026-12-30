#!/usr/bin/env python3
"""Cross-validation v2 of the route watch: warm hash edit, back/forward, book switch, invalid id recovery."""
import json, os, time
from playwright.sync_api import sync_playwright

BASE = os.environ.get('FOLIO_E2E_BASE', 'http://localhost:8901')
HERE = os.path.dirname(os.path.abspath(__file__))
RESULTS = []

def tc(name, ok, detail=''):
    RESULTS.append((name, bool(ok)))
    print(('PASS' if ok else 'FAIL'), name, detail, flush=True)

def state(page):
    return page.evaluate("""() => ({
        hash: location.hash,
        mode: document.body.getAttribute('data-mode'),
        open: window.folio && window.folio.reader ? window.folio.reader.isOpen : null,
        openId: window.folio && window.folio.reader && window.folio.reader.isOpen && window.folio.reader.meta ? window.folio.reader.meta.id : null,
    })""")

def open_via_canvas(page, want_id=None, tries=8):
    for _ in range(tries):
        page.mouse.click(700, 450)
        page.wait_for_timeout(2000)
        st = state(page)
        if st['open'] and (want_id is None or st['openId'] == want_id):
            return st
        if want_id and not st['open']:
            page.evaluate("(id) => window.folio.selectBook(id)", want_id)
            page.wait_for_timeout(2000)
    return state(page)

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, args=['--use-gl=swiftshader', '--enable-unsafe-swiftshader'])
    ctx = browser.new_context(viewport={'width': 1400, 'height': 900})
    page = ctx.new_page()
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)[:300]))
    page.goto(BASE + '/', wait_until='networkidle', timeout=120000)
    page.wait_for_timeout(3000)
    for fx in ['sample.txt', 'sample.epub']:
        page.set_input_files('#file-input', os.path.join(HERE, 'fixtures', fx))
        page.wait_for_timeout(2000)
    deadline = time.time() + 150
    ids = []
    while time.time() < deadline:
        ids = page.evaluate("() => window.folio && window.folio.metas.length >= 2 ? window.folio.metas.map(m => m.id) : []")
        if len(ids) >= 2: break
        page.wait_for_timeout(1000)
    A, B = ids[0], ids[1]
    print('books:', A, B)

    st = open_via_canvas(page, want_id=A)
    tc('open A via canvas', st['open'] and st['openId'] == A and st['hash'] == '#/book/' + A, json.dumps(st))

    # warm hash edit to shelf (pushes a history entry)
    page.evaluate("() => { location.hash = '#/'; }")
    page.wait_for_timeout(5000)
    st = state(page)
    tc('warm hash -> #/ closes the book', st['mode'] == 'shelf' and not st['open'], json.dumps(st))

    # BACK returns to the book URL -> engine should re-open A
    page.go_back(wait_until='networkidle')
    ok = False
    for _ in range(60):
        page.wait_for_timeout(1000)
        st = state(page)
        if st['open'] and st['openId'] == A:
            ok = True
            break
    tc('history BACK re-opens book A', ok and st['hash'] == '#/book/' + A, json.dumps(st))

    # FORWARD to shelf -> engine should close again
    page.go_forward(wait_until='networkidle')
    page.wait_for_timeout(5000)
    st = state(page)
    tc('history FORWARD closes the book', st['mode'] == 'shelf' and not st['open'], json.dumps(st))

    # warm hash: open B directly
    page.evaluate("(id) => { location.hash = '#/book/' + id; }", B)
    ok = False
    for _ in range(60):
        page.wait_for_timeout(1000)
        st = state(page)
        if st['open'] and st['openId'] == B and st['mode'] == 'reading':
            ok = True
            break
    tc('warm hash opens book B', ok, json.dumps(st))

    # warm hash: switch B -> A directly while reading
    page.evaluate("(id) => { location.hash = '#/book/' + id; }", A)
    ok = False
    for _ in range(90):
        page.wait_for_timeout(1000)
        st = state(page)
        if st['open'] and st['openId'] == A and st['mode'] == 'reading':
            ok = True
            break
    tc('warm hash switches B -> A while reading', ok, json.dumps(st))

    # close, then invalid deep link in same page (warm), then canvas open: URL sync must recover
    page.evaluate("() => window.folio.reader.close()")
    page.wait_for_timeout(8000)
    page.evaluate("() => { location.hash = '#/book/does-not-exist'; }")
    page.wait_for_timeout(4000)
    st_bad = state(page)
    tc('invalid book id: stays on shelf, no crash', st_bad['mode'] == 'shelf' and not st_bad['open'] and not errors,
       json.dumps(st_bad))
    st = open_via_canvas(page, want_id=A)
    tc('URL sync recovers after invalid id', st['open'] and st['openId'] == A and st['hash'] == '#/book/' + A,
       json.dumps(st))

    print('errors:', json.dumps(errors[:4]))
    browser.close()
    n = sum(1 for _, ok in RESULTS if ok)
    print(f'{n}/{len(RESULTS)} passed')
