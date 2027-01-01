#!/usr/bin/env python3
"""DO-886 PR #40 acceptance probe (TO): D1 failure surface, R2 read icon,
R3 cloud-fallback two-state icon, R4 cloud bookshelf in add-menu + auto-upload,
recorder script in built index.html. Local backend + scratch bucket; headless
Chromium against the production dist build.

Env: FOLIO_E2E_BASE (default http://127.0.0.1:18088), FOLIO_E2E_USER/PASS,
FOLIO_E2E_TXT, FOLIO_E2E_SHOTS.
Exit 0 = all pass, 1 = assertion failures.
"""
import base64, json, math, os, struct, tempfile, time
from playwright.sync_api import sync_playwright

BASE = os.environ.get("FOLIO_E2E_BASE", "http://127.0.0.1:18088")
USER = os.environ.get("FOLIO_E2E_USER", "to_v886_r3")
PW = os.environ.get("FOLIO_E2E_PASS", "test-pass-1234")
TXT = os.environ.get("FOLIO_E2E_TXT", "/tmp/folio-test-do886/test-book.txt")
SHOTS = os.environ.get("FOLIO_E2E_SHOTS", "/tmp/folio-test-do886")

RESULTS = []
def rec(name, ok, note=""):
    RESULTS.append((ok, name, note))
    print(("PASS" if ok else "FAIL"), "|", name, "|", note)

def wav_b64(seconds=0.25, rate=22050):
    n = int(seconds * rate)
    data = b"".join(struct.pack("<h", int(12000 * math.sin(2 * math.pi * 440 * i / rate))) for i in range(n))
    fmt = struct.pack("<HHIIHH", 1, 1, rate, rate * 2, 2, 16)
    riff = b"RIFF" + struct.pack("<I", 4 + (8 + 16) + (8 + len(data))) + b"WAVE"
    return base64.b64encode(riff + b"fmt " + struct.pack("<I", 16) + fmt + b"data" + struct.pack("<I", len(data)) + data).decode()

def login_sync(page, user, pw):
    # mirrors the proven gate flow (Create account for a fresh user)
    page.click("#settings-btn")
    page.wait_for_selector(".cloud-sync", timeout=10000)
    sw = page.locator(".cloud-sync button.switch[role=switch]")
    if sw.get_attribute("aria-checked") != "true":
        sw.click()
        page.wait_for_selector(".cloud-sync .cloud-field input[type=text]", timeout=8000)
    page.fill(".cloud-sync .cloud-field input[type=text]", user)
    page.fill(".cloud-sync .cloud-field input[type=password]", pw)
    try:
        with page.expect_response(lambda r: "/api/auth/register" in r.url, timeout=8000) as resp:
            page.click(".cloud-sync button:has-text('Create account')")
        ok = resp.value.status < 300
    except Exception:
        with page.expect_response(lambda r: "/api/auth/login" in r.url, timeout=8000) as resp:
            page.click(".cloud-sync button:has-text('Sign in')")
        ok = resp.value.status < 300
    # session stored (app may reload after settings pull)
    t0 = time.time()
    while time.time() - t0 < 30:
        tok = page.evaluate("() => Object.keys(localStorage).filter(k => /token|session|auth/i.test(k)).length")
        if tok:
            return ok
        page.wait_for_timeout(500)
    return False

def main():
    api_log = []
    synth_state = {"n": 0}

    with sync_playwright() as p:
        tmp = tempfile.mkdtemp(prefix="folio-r40-")
        ctx = p.chromium.launch_persistent_context(tmp, headless=True, locale="en-US", viewport={"width": 1440, "height": 900})
        page = ctx.pages[0] if ctx.pages else ctx.new_page()
        pageerrors, console_errs = [], []
        page.on("pageerror", lambda e: pageerrors.append(str(e)[:200]))
        page.on("console", lambda m: console_errs.append(m.text[:150]) if (m.type == "error" and "tongji" not in (m.text or "") and "favicon" not in (m.text or "")) else None)
        page.on("request", lambda r: api_log.append((r.method, r.url.replace(BASE, ""))) if BASE in r.url else None)

        # Mock cloud TTS: 1st sentence valid WAV, 2nd undecodable bytes, 3rd HTTP 500.
        def tts_route(route, request):
            if "/api/tts/synthesize" in request.url:
                synth_state["n"] += 1
                n = synth_state["n"]
                if n == 1:
                    route.fulfill(status=200, content_type="application/json",
                                  body=json.dumps({"source": "edgetts", "degraded": False, "format": "wav", "audio": wav_b64()}))
                elif n == 2:
                    route.fulfill(status=200, content_type="application/json",
                                  body=json.dumps({"source": "edgetts", "degraded": False, "format": "wav",
                                                   "audio": base64.b64encode(b"not-audio-at-all").decode()}))
                else:
                    route.fulfill(status=500, content_type="application/json", body=json.dumps({"error": {"code": "tts_down", "message": "mock tts down"}}))
            else:
                route.continue_()
        page.route("**/api/tts/**", tts_route)
        page.on("dialog", lambda d: d.accept())  # BooksPanel delete uses window.confirm

        page.goto(BASE + "/?dev")
        page.wait_for_load_state("networkidle")
        page.wait_for_timeout(1500)

        # ---- R4a: add menu has no cloud entry while sync is off; header has no #books-btn
        page.click("#add-btn")
        page.wait_for_timeout(400)
        menu_cloud = page.locator("#add-cloud-books").count()
        rec("R4a add menu hides cloud bookshelf while sync off", menu_cloud == 0, f"count={menu_cloud}")
        page.keyboard.press("Escape")
        page.wait_for_timeout(300)
        rec("R4b header has no legacy cloud-books button", page.locator("#books-btn").count() == 0, "")

        # ---- sign in + sync on
        rec("A0 sign-in + enable cloud sync", login_sync(page, USER, PW), "")
        page.goto(BASE + "/?dev")
        page.wait_for_load_state("networkidle")
        page.wait_for_timeout(1500)

        # ---- R4c: menu entry appears with sync on; named Cloud bookshelf
        page.click("#add-btn")
        page.wait_for_timeout(400)
        cb = page.locator("#add-cloud-books")
        rec("R4c add menu shows cloud bookshelf entry when sync on", cb.count() == 1 and "Cloud bookshelf" in (cb.inner_text() if cb.count() else ""), cb.inner_text() if cb.count() else "missing")
        page.keyboard.press("Escape")
        page.wait_for_timeout(300)

        # ---- R4d: local add reaches the cloud via the sync push only (D2: no legacy duplicate upload)
        api_log.clear()
        page.set_input_files("#file-input", TXT)
        t0 = time.time()
        book_id = None
        while time.time() - t0 < 90:
            rows = page.evaluate("""() => new Promise((res)=>{ indexedDB.databases().then((dbs)=>{ if(!dbs.some((d)=>d.name==='folio-library')) return res([]); const r=indexedDB.open('folio-library'); r.onsuccess=()=>{ if(!r.result.objectStoreNames.contains('books')) return res([]); const tx=r.result.transaction('books','readonly'); const q=tx.objectStore('books').getAll(); q.onsuccess=()=>res(q.result); }; }); })""")
            if rows:
                book_id = rows[0]["id"]
                break
            time.sleep(1.5)
        rec("A1 book imported locally", book_id is not None, f"id={book_id}")
        push_ok, legacy_posts, t1 = False, [], time.time()
        while time.time() - t1 < 60:
            # server truth: the sync-created row is visible in the cloud bookshelf list
            n = page.evaluate("""async () => {
                const k = Object.keys(localStorage).find(k => /token|session|auth/i.test(k));
                if (!k) return -1;
                let tok = null;
                try { const v = JSON.parse(localStorage.getItem(k)); tok = v.token || v.accessToken || (typeof v === 'string' ? v : null); } catch { tok = localStorage.getItem(k); }
                if (!tok) return -1;
                const r = await fetch('/api/books', { headers: { Authorization: 'Bearer ' + tok } });
                if (!r.ok) return -1;
                const d = await r.json();
                return (d.books || []).length;
            }""")
            if n and n >= 1:
                push_ok = True
            for (m, u) in api_log:
                if m == "POST" and u.startswith("/api/books") and "sync" not in u:
                    legacy_posts.append(u)
            if push_ok:
                break
            time.sleep(3)
        rec("R4d local add reaches the cloud bookshelf without reload (sync-created row visible server-side)", push_ok, f"elapsed<60s")
        rec("R4d2 no legacy duplicate upload (D2 fix: sync push is the only upload path)", not legacy_posts,
            f"legacy POSTs={legacy_posts}")

        # ---- R4e: cloud bookshelf modal: list + Retrieve/Delete, no upload/edit
        page.click("#add-btn")
        page.wait_for_timeout(300)
        page.click("#add-cloud-books")
        page.wait_for_selector(".books-modal", timeout=10000)
        page.wait_for_timeout(1500)
        modal = page.locator(".books-modal")
        rows = modal.locator(".books-list li.book-row")
        n_items = rows.count()
        has_retrieve = modal.locator("button:has-text('Retrieve')").count() > 0
        has_delete = modal.locator("button:has-text('Delete')").count() > 0
        no_upload = modal.locator("input[type=file], button:has-text('Upload')").count() == 0
        no_edit = modal.locator("input[type=text]").count() == 0
        rec("R4e cloud bookshelf lists book with Retrieve/Delete, no upload, no edit",
            n_items >= 1 and has_retrieve and has_delete and no_upload and no_edit,
            f"items={n_items} retrieve={has_retrieve} delete={has_delete} upload_free={no_upload} edit_free={no_edit}")
        titles = [rows.nth(i).locator(".book-title").inner_text() for i in range(n_items)]
        rec("R4h one added book appears exactly once in the cloud bookshelf (no legacy/sync duplicates)",
            n_items == 1, f"rows={n_items} titles={titles}")
        page.screenshot(path=os.path.join(SHOTS, "r40-cloud-bookshelf.png"))

        # ---- R4f: Retrieve downloads the original file
        dl_ok = ""
        try:
            with page.expect_download(timeout=20000) as dl_info:
                modal.locator("button:has-text('Retrieve')").first.click()
            dl = dl_info.value
            path = dl.path()
            dl_ok = f"{dl.suggested_filename} {os.path.getsize(path)}B"
            rec("R4f Retrieve downloads the book file", os.path.getsize(path) == os.path.getsize(TXT), dl_ok)
        except Exception as e:
            rec("R4f Retrieve downloads the book file", False, str(e)[:120])

        # ---- R4g: Delete removes it from the cloud list (native confirm auto-accepted)
        try:
            n_before = page.locator(".books-list li.book-row").count()
            modal.locator("button:has-text('Delete')").first.click()
            page.wait_for_timeout(2500)
            left = page.locator(".books-list li.book-row").count()
            rec("R4g Delete removes the book from cloud bookshelf", left == n_before - 1, f"{n_before}->{left}")
        except Exception as e:
            rec("R4g Delete removes the book from cloud bookshelf", False, str(e)[:120])
        page.keyboard.press("Escape")
        page.wait_for_timeout(400)

        # ---- R2/R3/D1 in the reader
        page.evaluate(f"window.folio.openBookById({json.dumps(book_id)})")
        t0 = time.time()
        while time.time() - t0 < 120:
            ph = page.evaluate("() => window.folio.reader && window.folio.reader.phase")
            if ph == "reading":
                break
            time.sleep(2)
        rec("A2 book opens in reader", ph == "reading", f"phase={ph}")

        # R2 default icon: crossed speaker (readOff), not the on-icon
        dflt = page.evaluate("""() => { const b = document.getElementById('rb-read'); return { di: b.getAttribute('data-i'), d: (b.querySelector('svg path')||{}).getAttribute ? b.querySelector('svg path').getAttribute('d') : '' }; }""")
        rec("R2a read button default icon is readOff (crossed speaker)", dflt["di"] == "readOff" and "15.9 9.3l5 5.2" in dflt["d"], json.dumps(dflt)[:110])

        # start read-aloud (dispatch: the reader tray auto-hides under the canvas)
        page.locator("#rb-read").dispatch_event("click")
        page.wait_for_timeout(4000)
        # R3: two-state cloud icon button, no text label
        tgl = page.locator(".tts-cloud-toggle")
        legacy_label = page.locator(".tts-toggle").count()
        rec("R3a cloud fallback is an icon button (no text label element)", tgl.count() == 1 and legacy_label == 0,
            f"toggle={tgl.count()} legacy_label={legacy_label}")
        if tgl.count():
            pressed0 = tgl.get_attribute("aria-pressed")
            slash0 = tgl.locator("svg").inner_html()
            tgl.click()
            page.wait_for_timeout(600)
            pressed1 = tgl.get_attribute("aria-pressed")
            slash1 = tgl.locator("svg").inner_html()
            rec("R3b toggling flips aria-pressed and icon gains slash",
                pressed0 == "false" and pressed1 == "true" and "M4 4l16 16" not in slash0 and "M4 4l16 16" in slash1,
                f"{pressed0}->{pressed1} slash={'M4 4l16 16' in slash1}")
        page.screenshot(path=os.path.join(SHOTS, "r40-readaloud-chip.png"))

        # D1 surface: let the session run; the cloud fallback stays untriggered here
        # (local mili engine works; cloud engages only on per-sentence failure), so the
        # exact 0-frame edge-tts chunk is not reproducible in this env. What IS verified:
        # the guards (code review + 11 unit cases), the crash mechanism (D1d), and that
        # the failure surface around TTS stays free of unhandled errors (D1b/D1c).
        time.sleep(12)
        page.screenshot(path=os.path.join(SHOTS, "r40-d1-after-empty.png"))
        crash = [e for e in pageerrors if "createBuffer" in e or "frames provided" in e]
        rec("D1b no createBuffer/0-frame crash during read-aloud", not crash, "; ".join(crash) or f"pageerrors={len(pageerrors)}")
        rec("D1c no unhandled page errors during read-aloud", not pageerrors, "; ".join(pageerrors[:2]) or "none")
        # graceful: either still alive, paused on failure notice, or stopped — but no crash overlay (#toast not stuck on error)
        # R2b: icon state follows session activity (aria-pressed flips when a session is/was live)
        st = page.evaluate("""() => { const b = document.getElementById('rb-read'); return { pressed: b.getAttribute('aria-pressed'), d: (b.querySelector('svg path')||{}).getAttribute ? b.querySelector('svg path').getAttribute('d') : '' }; }""")
        rec("R2b read icon reflects session state", (st["pressed"] == "true" and "15.5 8.5a5 5 0 0 1 0 7" in st["d"]) or (st["pressed"] == "false" and "15.9 9.3l5 5.2" in st["d"]),
            json.dumps(st)[:110])
        # stop session if running
        if st["pressed"] == "true":
            page.locator("#rb-read").dispatch_event("click")
            page.wait_for_timeout(1500)
            st2 = page.evaluate("""() => { const b = document.getElementById('rb-read'); return { pressed: b.getAttribute('aria-pressed'), d: b.querySelector('svg path').getAttribute('d') }; }""")
            rec("R2c stopping restores the readOff icon", st2["pressed"] == "false" and "15.9 9.3l5 5.2" in st2["d"], json.dumps(st2)[:110])

        # crash mechanism proof: this Chromium really throws on createBuffer(...,0,...) — the guard is what stands between
        mech = page.evaluate("""() => { try { new AudioContext().createBuffer(1, 0, 44100); return 'no-throw'; } catch (e) { return String(e); } }""")
        rec("D1d createBuffer zero-frame throws in this browser (guard is load-bearing)", "frames provided" in mech, mech[:90])

        harness_noise = ("Failed to load resource", "net::ERR_FAILED", "500 (Internal Server Error)")
        real_errs = [e for e in console_errs if not any(n in e for n in harness_noise)]
        rec("E0 zero console errors on profile (harness-induced mock/abort noise excluded)", not real_errs, "; ".join(real_errs[:2]) or "none")
        ctx.close()

    # recorder + tracker scripts in the BUILT index.html (dolfly's requirement: both kept)
    dist_idx = os.environ.get("FOLIO_E2E_DIST", os.path.join(os.path.dirname(os.path.abspath(__file__)), "folio", "dist"))
    idx = open(os.path.join(dist_idx, "index.html"), encoding="utf-8").read()
    both = idx.count("tongji.cofire.cn/script.js") == 1 and idx.count("tongji.cofire.cn/recorder.js") == 1
    same_id = idx.count('data-website-id="01a2cd95-6ab3-708e-a055-b46f54bd9eed"') == 2
    before_body = idx.find("recorder.js") < idx.rfind("</body>")
    rec("A3 built index.html keeps tracker AND recorder, same site id, before </body>", both and same_id and before_body,
        f"script.js={idx.count('script.js')} recorder.js={idx.count('recorder.js')} ids={idx.count('data-website-id')}")

    failed = [r for r in RESULTS if not r[0]]
    print(f"\n==== {len(RESULTS) - len(failed)}/{len(RESULTS)} PASS ====")
    return 1 if failed else 0

if __name__ == "__main__":
    raise SystemExit(main())
