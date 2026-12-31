#!/usr/bin/env python3
"""DO-889 read-aloud E2E — toolbar in-page reading, stop/resume, auto/manual turn.

Runs against the built dist/ (same static server as e2e.py). Needs the bundled
mili assets (public/mili/*) — the local engine synthesizes on-device, no backend.

Environment note (SwiftShader software rendering + shared CPU): every synthesis
and turn here is far slower than real hardware, and the mili engine synthesizes
on the page's main thread, so clicks can take tens of seconds to dispatch.
Worse, playback speed here is bursty: a sentence can be followed by a whole
page draining in seconds once the producer runs ahead. So every assertion that
pairs two observable states reads them ATOMICALLY in one evaluate, and every
wait polls — never a fixed sleep compared against an earlier snapshot.

Fixture: a hand-built 8-page PDF (Helvetica, one-liner text objects), because
the TXT typesetter paginates by heuristics and cannot promise N content pages.
Each page carries two short English sentences — the on-device mili voice reads
Latin text letter-wise; audio quality is not what this suite judges.

Flow across three content spreads [2,3] -> [4,5] -> [6,7]:
  RA1  tray holds the single read toggle (开启朗读), no legacy text strip/fab.
  RA2  start reads the CURRENT spread (not page 1); the sentence wash and the
       persisted position agree on the sounded page (atomic read).
  RA3  sentence index advances within a page; the toolbar toggle then stops:
       chip gone, wash cleared, position kept and frozen.
  RA4  reopening resumes the saved page at/after the saved sentence.
  RA6  a manual turn mid-read re-roots reading to the new spread.
  RA5  the new spread draining auto-turns; reading continues on the next one.
  RA7  closing the reader mid-read tears the session down (chip gone).
  RA8  zero page errors across the whole run.
  RA9  en-US locale smoke (i18n rebase round): the toggle reads 'Start reading'
       / 'Stop reading' and starts/stops a session. The main context runs with
       locale='zh-CN' so RA1/RA2d assert the zh-CN labels deterministically.
"""
import json, os, sys, time
from playwright.sync_api import sync_playwright

BASE = os.environ.get('FOLIO_E2E_BASE', 'http://localhost:8901')
HERE = os.path.dirname(os.path.abspath(__file__))
SHOTS = os.environ.get('FOLIO_E2E_SHOTS', os.path.join(HERE, 'shots'))
os.makedirs(SHOTS, exist_ok=True)
RESULTS = []

def tc(name, ok, detail=''):
    RESULTS.append({'case': name, 'pass': bool(ok), 'detail': str(detail)[:600]})
    print(f"{'PASS' if ok else 'FAIL'}  {name}  {detail}", flush=True)

# ---------------------------------------------------------------- fixture PDF

def make_pdf(path, pages):
    """A minimal valid PDF: one Helvetica text block per page, exact pagination."""
    objects = []  # (number, body)
    kids = ' '.join(f'{3 + i * 2} 0 R' for i in range(len(pages)))
    objects.append((1, '<< /Type /Catalog /Pages 2 0 R >>'))
    objects.append((2, f'<< /Type /Pages /Kids [{kids}] /Count {len(pages)} >>'))
    font_obj = 3 + len(pages) * 2
    for i, lines in enumerate(pages):
        n = 3 + i * 2
        stream = 'BT /F1 20 Tf 72 700 Td ' + ' 0 -36 Td '.join(f'({t}) Tj' for t in lines) + ' ET'
        objects.append((n, f'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] '
                           f'/Resources << /Font << /F1 {font_obj} 0 R >> >> /Contents {n + 1} 0 R >>'))
        objects.append((n + 1, f'<< /Length {len(stream.encode())} >>\nstream\n{stream}\nendstream'))
    objects.append((font_obj, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'))

    out = bytearray(b'%PDF-1.4\n')
    offsets = {}
    for n, body in objects:
        offsets[n] = len(out)
        out += f'{n} 0 obj\n{body}\nendobj\n'.encode()
    xref_at = len(out)
    count = max(offsets) + 1
    out += f'xref\n0 {count}\n'.encode()
    out += b'0000000000 65535 f \n'
    for n in range(1, count):
        out += f'{offsets.get(n, 0):010d} 00000 n \n'.encode()
    out += f'trailer\n<< /Size {count} /Root 1 0 R >>\nstartxref\n{xref_at}\n%%EOF'.encode()
    with open(path, 'wb') as f:
        f.write(bytes(out))

def fixture():
    path = os.path.join(HERE, 'fixtures', 'readaloud.pdf')
    os.makedirs(os.path.dirname(path), exist_ok=True)
    pages = [['Read aloud probe book.']]
    for i in range(2, 9):
        pages.append([f'Probe page {i} sentence one.', f'Page {i} sentence two follows.', f'Page {i} sentence three ends.'])
    make_pdf(path, pages)
    return path

# ------------------------------------------------------------------- helpers

def books(page):
    return page.evaluate("""async () => {
      const db = await new Promise((res, rej) => { const r = indexedDB.open('folio-library'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
      if (!db.objectStoreNames.contains('books')) return [];
      const tx = db.transaction('books');
      return await new Promise((res, rej) => { const q = tx.objectStore('books').getAll(); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
    }""")

def wait_reading(page, timeout=240):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if page.evaluate("() => window.folio.reader.isOpen && window.folio.reader.phase === 'reading'"):
            return True
        page.wait_for_timeout(1000)
    return False

def spread(page):
    return page.evaluate("""() => {
      const r = window.folio.reader;
      const sp = r.spreadPages();
      const solo = r.solo ? [r.pageHere()] : null;
      return { left: sp.left, right: sp.right, solo: r.solo, pages: solo || [sp.left, sp.right].filter(p => p > 0) };
    }""")

def position(page, book_id):
    return page.evaluate("""(id) => {
      const raw = localStorage.getItem('folio.tts.position.' + id);
      return raw ? JSON.parse(raw) : null;
    }""", book_id)

def pos_hl(page, book_id):
    """Position and wash, read in ONE JS task so they cannot straddle a sentence change."""
    return page.evaluate("""(id) => {
      const raw = localStorage.getItem('folio.tts.position.' + id);
      const r = window.folio.reader;
      const o = r.ink && r.ink.over;
      return { pos: raw ? JSON.parse(raw) : null,
               over: o ? { page: o.page, boxes: (o.wash || []).length } : null };
    }""", book_id)

def wait_position(page, book_id, pred, timeout, desc):
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        last = position(page, book_id)
        if last and pred(last):
            return last
        page.wait_for_timeout(1000)
    print(f'   ... timeout waiting {desc}; last position={json.dumps(last)}', flush=True)
    return None

def wait_ui(page, pred, timeout, desc):
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        last = chip(page)
        if pred(last):
            return last
        page.wait_for_timeout(1000)
    print(f'   ... timeout waiting {desc}; last ui={json.dumps(last, ensure_ascii=False)}', flush=True)
    return None

def over(page):
    return page.evaluate("""() => {
      const r = window.folio.reader;
      const o = r.ink && r.ink.over;
      return o ? { page: o.page, boxes: (o.wash || []).length } : null;
    }""")

def chip(page):
    return page.evaluate("""() => ({
      chip: !!document.querySelector('.tts-chip'),
      strip: !!document.querySelector('.tts-strip'),
      fab: !!document.querySelector('.tts-fab'),
      text: !!document.querySelector('.tts-text'),
      pressed: document.getElementById('rb-read')?.getAttribute('aria-pressed'),
      label: document.getElementById('rb-read')?.getAttribute('aria-label'),
    })""")

def page_has_story(page, sp):
    """words() is null until the page's text is extracted — poll, don't judge once."""
    deadline = time.time() + 120
    while time.time() < deadline:
        got = page.evaluate("""(pages) => {
          const r = window.folio.reader;
          let pending = false;
          for (const p of pages) {
            const t = r.text && r.text.words(p);
            if (!t) { pending = true; continue; }
            if (/Probe page/.test(t.str)) return 'yes';
          }
          return pending ? 'pending' : 'no';
        }""", sp['pages'])
        if got == 'yes':
            return True
        if got == 'no':
            return False
        page.wait_for_timeout(2000)
    return False

def turn_next(page, sp, timeout=300):
    """Click #rb-next and wait for the spread to change; None when at the end."""
    if page.evaluate("() => document.getElementById('rb-next').disabled"):
        return None
    page.click('#rb-next')
    deadline = time.time() + timeout
    while time.time() < deadline:
        page.wait_for_timeout(1000)
        cur = spread(page)
        if cur['pages'] != sp['pages']:
            return cur
    return None

# ----------------------------------------------------------------------- run

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, args=[
        '--use-gl=swiftshader', '--enable-unsafe-swiftshader',
        '--autoplay-policy=no-user-gesture-required',
    ])
    ctx = browser.new_context(viewport={'width': 1400, 'height': 900}, locale='zh-CN')
    ctx.set_default_timeout(300000)  # synthesis jank can hold the main thread for a minute
    page = ctx.new_page()
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)[:300]))
    page.on('console', lambda m: errors.append('console.error: ' + m.text[:200]) if m.type == 'error' else None)

    page.goto(BASE + '/', wait_until='networkidle', timeout=120000)
    page.wait_for_timeout(4000)
    page.set_input_files('#file-input', fixture())
    book = None
    for _ in range(90):
        got = [b for b in books(page) if (b.get('fileName') or '').endswith('readaloud.pdf')]
        if got:
            book = got[0]
            break
        page.wait_for_timeout(1000)
    bid = book['id'] if book else None
    print(f'imported book: id={bid} pages={book and book.get("pages")}', flush=True)

    opened = False
    for _ in range(6):
        page.mouse.click(700, 450)
        page.wait_for_timeout(2000)
        if page.evaluate("() => window.folio.reader.isOpen"):
            opened = True
            break
    ready = opened and wait_reading(page)
    tc('RA0 book imported and reader interactive', ready, f'opened={opened} id={bid}')

    # ---------- RA1 toolbar entry, legacy strip gone ----------
    ui = chip(page)
    tc('RA1 read toggle in tray; no floating text strip/fab',
       ui['label'] == '开启朗读' and ui['pressed'] == 'false' and not ui['strip'] and not ui['fab'] and not ui['text'],
       json.dumps(ui, ensure_ascii=False))

    # ---------- seek the first story spread, then start reading ----------
    sp = spread(page)
    for _ in range(6):
        if page_has_story(page, sp):
            break
        nxt = turn_next(page, sp)
        if nxt is None:
            break
        sp = nxt
    story = page_has_story(page, sp)
    tc('RA2a reached a story spread', story, f'spread={sp}')

    page.click('#rb-read')
    pos = wait_position(page, bid, lambda x: True, 420, 'first persisted position (model load + first synthesis)')
    sp_now = spread(page)
    tc('RA2b starts on the current spread, not page 1',
       bool(pos) and pos['page'] in sp_now['pages'] and all(pn > 1 for pn in sp_now['pages']),
       f'pos={json.dumps(pos)} spread={sp_now}')

    # wash and position must agree on the sounded page — read atomically, poll
    # past the (page-end clear, next-page draw) transition if sampled mid-hop
    pair = None
    deadline = time.time() + 300
    while time.time() < deadline:
        pair = pos_hl(page, bid)
        if pair['pos'] and pair['over'] and pair['over']['page'] == pair['pos']['page'] and pair['over']['boxes'] > 0:
            break
        page.wait_for_timeout(1000)
    page.screenshot(path=os.path.join(SHOTS, 'ra2-reading.png'))
    tc('RA2c sentence wash drawn on the sounded page',
       bool(pair) and bool(pair['pos']) and bool(pair['over']) and pair['over']['page'] == pair['pos']['page'] and pair['over']['boxes'] > 0,
       json.dumps(pair))
    ui = chip(page)
    tc('RA2d chip shows 关闭朗读 state, still no text strip',
       ui['chip'] and ui['label'] == '关闭朗读' and ui['pressed'] == 'true' and not ui['strip'] and not ui['text'],
       json.dumps(ui, ensure_ascii=False))

    # every page carries two sentences: the index must advance on some page
    pos2 = wait_position(page, bid, lambda x: x['sentence'] >= 1, 420, 'a second sentence within one page')
    tc('RA3a sentence index advances within a page', bool(pos2), f'later={json.dumps(pos2)}')

    # ---------- RA3 stop via the toolbar toggle ----------
    page.click('#rb-read')  # 关闭朗读
    ui = wait_ui(page, lambda u: not u['chip'], 300, 'chip to disappear after stop')
    hl = over(page)
    kept0 = position(page, bid)
    page.wait_for_timeout(8000)
    kept1 = position(page, bid)
    tc('RA3b stop: chip gone, wash cleared, toggle back to 开启朗读',
       bool(ui) and ui['label'] == '开启朗读' and ui['pressed'] == 'false' and hl is None,
       f'ui={json.dumps(ui, ensure_ascii=False)} over={hl}')
    tc('RA3c position kept and frozen after stop (queue really stopped)',
       bool(kept0) and kept0.get('book') == bid and kept0 == kept1,
       f'kept0={json.dumps(kept0)} kept1={json.dumps(kept1)}')

    # ---------- RA4 resume at the saved page/sentence ----------
    page.click('#rb-read')
    resumed = wait_position(page, bid,
                            lambda x: kept0 and x['page'] == kept0['page'] and x['sentence'] >= kept0['sentence'],
                            420, 'resumed position')
    tc('RA4 reopen resumes the saved page at/after the saved sentence',
       bool(resumed), f'kept={json.dumps(kept0)} resumed={json.dumps(resumed)}')

    # ---------- RA5 the spread drains -> auto-turn, reading continues ----------
    # (before any manual turn, so the two never race at a spread boundary)
    sp5 = spread(page)
    t0 = time.time()
    auto = None
    while time.time() - t0 < 900:
        page.wait_for_timeout(2000)
        cur = spread(page)
        if cur['pages'] != sp5['pages']:
            auto = cur
            break
    if auto:
        pos5 = wait_position(page, bid, lambda x: x['page'] in auto['pages'], 420, 'position on the auto-turned spread')
        page.screenshot(path=os.path.join(SHOTS, 'ra5-autoturn.png'))
    else:
        pos5 = None
    tc('RA5 spread drained -> auto-turn, reading continues on the new spread',
       bool(auto) and bool(pos5), f'spread {sp5} -> {auto} pos={json.dumps(pos5)}')

    # ---------- RA6 manual turn mid-read re-roots reading ----------
    # wait until the first page of the new spread is sounding, so pages 4(s1,s2)
    # and 5(s0..s2) give the manual click a wide, race-free window
    if auto:
        wait_position(page, bid, lambda x: x['page'] == auto['pages'][0] and x['sentence'] >= 0, 300,
                      'first sentence of the auto-turned spread')
        manual = turn_next(page, auto)
        if manual:
            pos4 = wait_position(page, bid, lambda x: x['page'] in manual['pages'], 420,
                                 'position on the manually-turned spread')
        else:
            pos4 = None
        tc('RA6 manual turn: reading re-roots to the new spread',
           bool(manual) and bool(pos4), f'spread {auto} -> {manual} pos={json.dumps(pos4)}')

    # ---------- RA7 closing the reader tears the session down ----------
    page.click('#rb-close')
    st = None
    deadline = time.time() + 180
    while time.time() < deadline:
        page.wait_for_timeout(2000)
        st = page.evaluate("() => ({ open: window.folio.reader.isOpen, chip: !!document.querySelector('.tts-chip') })")
        if not st['open']:
            break
    tc('RA7 reader closed mid-read: session torn down', bool(st) and not st['open'] and not st['chip'], json.dumps(st))

    tc('RA8 zero page errors across the whole run', not errors, ';'.join(errors[:3]))

    # ---------- RA9 en-US locale smoke: i18n labels + toggle still work ----------
    ctx2 = browser.new_context(viewport={'width': 1400, 'height': 900}, locale='en-US')
    ctx2.set_default_timeout(300000)
    pg = ctx2.new_page()
    errs2 = []
    pg.on('pageerror', lambda e: errs2.append(str(e)[:300]))
    pg.goto(BASE + '/', wait_until='networkidle', timeout=120000)
    pg.wait_for_timeout(4000)
    pg.set_input_files('#file-input', fixture())
    book2 = None
    for _ in range(90):
        got = [b for b in books(pg) if (b.get('fileName') or '').endswith('readaloud.pdf')]
        if got:
            book2 = got[0]
            break
        pg.wait_for_timeout(1000)
    opened2 = False
    if book2:
        for _ in range(6):
            pg.mouse.click(700, 450)
            pg.wait_for_timeout(2000)
            if pg.evaluate("() => window.folio.reader.isOpen"):
                opened2 = True
                break
    ready2 = opened2 and wait_reading(pg)
    ui9 = chip(pg) if ready2 else None
    start_ok = bool(ui9) and ui9['label'] == 'Start reading' and ui9['pressed'] == 'false'
    if start_ok:
        pg.click('#rb-read')
        t0 = time.time()
        while time.time() - t0 < 300:
            pg.wait_for_timeout(2000)
            pos9 = position(pg, book2['id'])
            if pos9:
                break
        ui9 = chip(pg)
    stop_ok = bool(ui9) and ui9['chip'] and ui9['label'] == 'Stop reading' and ui9['pressed'] == 'true'
    if stop_ok:
        pg.click('#rb-read')
        pg.wait_for_timeout(3000)
        ui9 = chip(pg)
    back_ok = bool(ui9) and not ui9['chip'] and ui9['label'] == 'Start reading'
    tc('RA9 en-US locale: Start/Stop reading labels, session starts and stops',
       ready2 and start_ok and stop_ok and back_ok and not errs2,
       f'ready={ready2} start={start_ok} stop={stop_ok} back={back_ok} errs={errs2[:1]}')
    browser.close()

print('---SUMMARY---')
npass = sum(1 for r in RESULTS if r['pass'])
print(f'{npass}/{len(RESULTS)} passed')
json.dump(RESULTS, open(os.path.join(HERE, 'read-aloud-results.json'), 'w'), indent=1, ensure_ascii=False)
sys.exit(0 if npass == len(RESULTS) else 1)
