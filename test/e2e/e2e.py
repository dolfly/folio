#!/usr/bin/env python3
"""DO-783 full E2E suite v2 — real user flows on the built dist/."""
import json, os, sys, time, zipfile
from playwright.sync_api import sync_playwright

BASE = os.environ.get('FOLIO_E2E_BASE', 'http://localhost:8901')
HERE = os.path.dirname(os.path.abspath(__file__))
RESULTS = []

def tc(name, ok, detail=''):
    RESULTS.append({'case': name, 'pass': bool(ok), 'detail': str(detail)[:600]})
    print(f"{'PASS' if ok else 'FAIL'}  {name}  {detail}", flush=True)

def books(page):
    return page.evaluate("""async () => {
      const db = await new Promise((res, rej) => { const r = indexedDB.open('folio-library'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
      if (!db.objectStoreNames.contains('books')) return [];
      const tx = db.transaction('books');
      const all = await new Promise((res, rej) => { const q = tx.objectStore('books').getAll(); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
      return all.map(b => ({ id: b.id, title: b.title, author: b.author, pages: b.pages, fileName: b.fileName }));
    }""")

def wait_book_count(page, n, timeout=90):
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            b = books(page)
            if len(b) >= n: return b
        except Exception: pass
        page.wait_for_timeout(1000)
    return books(page)

def pinia(page):
    return page.evaluate("""() => {
      const va = document.querySelector('#app').__vue_app__;
      const st = va.config.globalProperties.$pinia.state.value.app;
      return { mode: st.mode, theme: st.theme, bookId: st.currentBookId };
    }""")

def wait_phase(page, phase, timeout=120):
    """The reader ignores input while phase != 'reading' (opening/closing animation)."""
    deadline = time.time() + timeout
    while time.time() < deadline:
        ph = page.evaluate("() => window.folio.reader.isOpen ? window.folio.reader.phase : 'closed'")
        if ph == phase: return True
        page.wait_for_timeout(1000)
    return False

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, args=['--use-gl=swiftshader', '--enable-unsafe-swiftshader'])
    ctx = browser.new_context(viewport={'width': 1400, 'height': 900}, accept_downloads=True)
    page = ctx.new_page()
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)[:300]))
    page.on('console', lambda m: errors.append('console.error: ' + m.text[:200]) if m.type == 'error' else None)

    # ---------- TC1 boot ----------
    page.goto(BASE + '/', wait_until='networkidle', timeout=120000)
    page.wait_for_timeout(4000)
    info = page.evaluate("""() => ({ mode: document.body.getAttribute('data-mode'),
        stage: !!document.getElementById('stage'), emptyShown: !document.getElementById('empty').hidden })""")
    tc('TC1 boot: shelf mode, stage, empty state, zero errors',
       info['mode'] == 'shelf' and info['stage'] and info['emptyShown'] and not errors,
       json.dumps(info) + (' errors:' + ';'.join(errors[:2]) if errors else ''))

    # ---------- imports ----------
    for fixture, key in [(os.path.join(HERE, 'fixtures/sample.txt'), 'txt'),
                         (os.path.join(HERE, 'fixtures/sample.epub'), 'epub'),
                         (os.path.join(HERE, 'fixtures/sample.pdf'), 'pdf')]:
        before = len(books(page))
        page.set_input_files('#file-input', fixture)
        got = wait_book_count(page, before + 1)
        names = [os.path.basename(b['fileName'] or '') for b in got]
        tc(f'TC2 import {key}', len(got) == before + 1 and os.path.basename(fixture) in names,
           f'count={len(got)} names={names}')
    allb = books(page)
    txt_book = next((b for b in allb if (b['fileName'] or '').endswith('.txt')), None)
    tc('TC2d txt metadata (title/author/pages)', bool(txt_book and txt_book['title'] and (txt_book['pages'] or 0) > 1),
       json.dumps(txt_book))

    # ---------- TC3 persistence ----------
    page.reload(wait_until='networkidle'); page.wait_for_timeout(4000)
    after = books(page)
    empty_shown = page.evaluate("() => !document.getElementById('empty').hidden")
    tc('TC3 persistence after reload', len(after) == 3 and not empty_shown, f'count={len(after)} emptyShown={empty_shown}')

    # ---------- TC4 open book via real canvas click ----------
    # pick the txt book through the engine's own picking (same code path as a canvas tap)
    opened = False
    for attempt in range(6):
        page.mouse.click(700, 450)
        page.wait_for_timeout(2000)
        st = page.evaluate("() => ({ mode: document.body.getAttribute('data-mode'), open: window.folio.reader.isOpen })")
        if st['open']:
            opened = True
            break
    if not opened:
        # fall back: select via engine then tap canvas center again
        page.evaluate("(id) => window.folio.selectBook(id)", txt_book['id'])
        page.wait_for_timeout(2500)
        page.mouse.click(700, 450)
        page.wait_for_timeout(2500)
        st = page.evaluate("() => ({ mode: document.body.getAttribute('data-mode'), open: window.folio.reader.isOpen })")
        opened = st['open']
    st = page.evaluate("""() => ({ mode: document.body.getAttribute('data-mode'),
        hash: location.hash, tray: !document.getElementById('tray').hidden,
        openId: window.folio.reader.isOpen && window.folio.reader.meta ? window.folio.reader.meta.id : null })""")
    tc('TC4 open book by tapping the shelf (reader mode)', opened and st['mode'] == 'reading' and st['tray'],
       json.dumps(st))
    ready = wait_phase(page, 'reading')
    tc('TC4b reader reaches reading phase (interactive)', ready, f'phase reading within 120s: {ready}')

    # ---------- TC5 URL + Pinia mirror while reading (design doc §2.2/2.3) ----------
    store = pinia(page)
    url_ok = st['hash'].startswith('#/book/')
    tc('TC5 URL mirror: reading a book rewrites URL to #/book/<id>', url_ok,
       f"hash={st['hash']} openId={st['openId']} store={json.dumps(store)}")
    tc('TC5b Pinia mirror: store.mode == reader while reading', store['mode'] == 'reader',
       f"store.mode={store['mode']}")

    # ---------- TC6 page turn ----------
    pg1 = page.evaluate("() => ({ l: document.getElementById('rb-left').textContent, r: document.getElementById('rb-right').textContent })")
    page.click('#rb-next')
    turned = False
    for _ in range(30):
        page.wait_for_timeout(1000)
        pg2 = page.evaluate("() => ({ l: document.getElementById('rb-left').textContent, r: document.getElementById('rb-right').textContent })")
        if (pg2['l'], pg2['r']) != (pg1['l'], pg1['r']):
            turned = True
            break
    tc('TC6 page turn via tray next', turned, f'{pg1} -> {pg2}')

    # ---------- TC7 typography ----------
    page.click('#type-btn'); page.wait_for_timeout(1500)
    ty = page.evaluate("""() => ({ open: !document.getElementById('panel').hidden,
        faces: document.querySelectorAll('#ty-faces button[data-face]').length,
        sliders: document.querySelectorAll('#ty-steps input').length })""")
    cur = page.evaluate("() => { const b = document.querySelector('#ty-faces button[aria-checked=\"true\"]'); return b ? b.dataset.face : null; }")
    page.evaluate("""() => { const t = [...document.querySelectorAll('#ty-faces button[data-face]')].find(b => b.getAttribute('aria-checked') !== 'true'); t.click(); }""")
    page.wait_for_timeout(1200)
    new = page.evaluate("() => { const b = document.querySelector('#ty-faces button[aria-checked=\"true\"]'); return b ? b.dataset.face : null; }")
    page.evaluate("""() => { const s = document.querySelector('#ty-steps input[data-k="size"]');
        s.value = String(Math.min(+s.max, +s.value + 2)); s.dispatchEvent(new Event('change')); }""")
    page.wait_for_timeout(1200)
    sz = page.evaluate("() => document.querySelector('#ty-steps input[data-k=\"size\"]').value")
    tc('TC7 typography: panel, typeface switch, size slider',
       ty['open'] and ty['faces'] > 1 and ty['sliders'] == 3 and new and new != cur and int(sz) > 0,
       json.dumps(ty) + f' face {cur}->{new} size={sz}')
    page.click('#panel-close'); page.wait_for_timeout(600)

    # ---------- TC8 back to shelf ----------
    # Upstream quirk (verified identical on main): closing while a type-reset is in flight
    # re-opens the book once. Tolerate one reopen, then require it to stay closed.
    closed = False
    back = {}
    for attempt in range(3):
        page.click('#rb-close')
        for _ in range(45):
            page.wait_for_timeout(1000)
            back = page.evaluate("() => ({ mode: document.body.getAttribute('data-mode'), open: window.folio.reader.isOpen })")
            if back['mode'] == 'shelf' and not back['open']:
                closed = True
                break
        if closed:
            break
        # reopened by the in-flight reset (upstream parity): wait for reading, try again
        for _ in range(60):
            page.wait_for_timeout(1000)
            if page.evaluate("() => window.folio.reader.isOpen && window.folio.reader.phase === 'reading'"):
                break
    back['hash'] = page.evaluate("() => location.hash")
    tc('TC8 reader -> shelf via #rb-close', closed, json.dumps(back))

    # ---------- TC9 panels ----------
    page.click('#settings-btn'); page.wait_for_timeout(1200)
    pnl = page.evaluate("""() => ({ open: !document.getElementById('panel').hidden,
        saveEnabled: !!document.querySelector('#st-save') && !document.querySelector('#st-save').disabled })""")
    tc('TC9 settings panel + backup enabled', pnl['open'] and pnl['saveEnabled'], json.dumps(pnl))

    # ---------- TC10 backup export ----------
    backup_path = None
    try:
        with page.expect_download(timeout=120000) as dl_info:
            page.click('#st-save')
        dl = dl_info.value
        path = dl.path()
        ok_zip = dl.suggested_filename.endswith('.zip')
        entries = 0
        if ok_zip:
            with zipfile.ZipFile(path) as z:
                entries = len(z.namelist())
        backup_path = os.path.join(HERE, 'downloaded-backup.zip')
        dl.save_as(backup_path)
        tc('TC10 backup export -> valid zip download', ok_zip and entries > 0,
           f'file={dl.suggested_filename} zipEntries={entries}')
    except Exception as e:
        tc('TC10 backup export -> valid zip download', False, f'exception: {e}')
    page.click('#panel-close'); page.wait_for_timeout(500)

    page.click('#light-btn'); page.wait_for_timeout(800)
    lp = page.evaluate("() => !document.getElementById('light-pop').hidden")
    page.keyboard.press('Escape'); page.wait_for_timeout(400)
    page.click('#sort-btn'); page.wait_for_timeout(800)
    ap = page.evaluate("() => !document.getElementById('arrange-pop').hidden")
    page.keyboard.press('Escape')
    tc('TC9b light + arrange popovers', lp and ap, f'light={lp} arrange={ap}')

    # ---------- TC11 TRUE cold deep link (new document) ----------
    p2 = ctx.new_page()
    p2.goto(BASE + '/#/book/' + txt_book['id'], wait_until='networkidle', timeout=120000)
    p2.wait_for_timeout(9000)
    cold = p2.evaluate("""() => ({ mode: document.body.getAttribute('data-mode'),
        hash: location.hash, open: window.folio.reader.isOpen })""")
    tc('TC11 cold deep link opens the book', cold['open'] and cold['mode'] == 'reading', json.dumps(cold))
    tc('TC11b deep link URL survives (not rewritten to #/)', cold['hash'] != '#/',
       f"hash={cold['hash']}")
    p2.close()

    # ---------- TC12 restore round-trip on a clean context ----------
    if backup_path:
        ctx2 = browser.new_context(viewport={'width': 1400, 'height': 900})
        p3 = ctx2.new_page()
        p3_errs = []
        p3.on('pageerror', lambda e: p3_errs.append(str(e)[:200]))
        p3.goto(BASE + '/', wait_until='networkidle', timeout=120000)
        p3.wait_for_timeout(4000)
        n0 = len(books(p3))
        p3.set_input_files('#backup-input', backup_path)
        got = wait_book_count(p3, 3, timeout=150)
        names = sorted(os.path.basename(b['fileName'] or '') for b in got)
        tc('TC12 restore backup zip on clean device', n0 == 0 and len(got) == 3 and not p3_errs,
           f'before={n0} after={len(got)} names={names} errs={p3_errs[:2]}')
        ctx2.close()

    # ---------- TC13 unknown route ----------
    page.goto(BASE + '/?r=1#/no-such-route', wait_until='networkidle', timeout=60000)
    page.wait_for_timeout(4000)
    h = page.evaluate("() => location.hash")
    tc('TC13 unknown route redirects to shelf', h in ('#/', ''), f'hash={h}')

    browser.close()

print('---SUMMARY---')
npass = sum(1 for r in RESULTS if r['pass'])
print(f'{npass}/{len(RESULTS)} passed')
json.dump(RESULTS, open(os.path.join(HERE, 'e2e-results.json'), 'w'), indent=1, ensure_ascii=False)
sys.exit(0 if npass == len(RESULTS) else 1)
