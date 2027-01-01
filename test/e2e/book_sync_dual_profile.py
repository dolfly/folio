#!/usr/bin/env python3
"""DO-886 rd_test: dual-profile book cloud-sync e2e (TO independent verification).

Local server: Go backend + PR #38 SPA build, scratch S3 bucket.
Phases:
  C0  profile A cold start, sync OFF  -> zero /api requests
  C1  enable sync + create account    -> book engine fires (manifest GET)
  C2  add TXT mid-session, wait 15s   -> manifest check (PO B1 repro step)
  C3  reload (cold start, session on) -> book pushed: manifest + state + assets
  C4  set reading position, reload    -> server readingState.spread matches local
  C5  profile B (fresh): zero /api cold; login -> book pulled (file/text/state)
  C6  G1: paper editor labels localized (no raw paper.* keys)
"""
import json
import re
import shutil
import sys
import tempfile
import time
import urllib.request

from playwright.sync_api import sync_playwright

import os

BASE = os.environ.get("FOLIO_E2E_BASE", "http://127.0.0.1:18088")
USER = os.environ.get("FOLIO_E2E_USER", "to_v886_dual")
PW = os.environ.get("FOLIO_E2E_PASS", "test-pass-1234")
HERE = os.path.dirname(os.path.abspath(__file__))
TXT = os.environ.get("FOLIO_E2E_TXT", os.path.join(HERE, "fixtures", "test-book.txt"))


def ensure_fixture():
    if os.path.exists(TXT):
        return
    os.makedirs(os.path.dirname(TXT), exist_ok=True)
    with open(TXT, "w", encoding="utf-8") as f:
        f.write(FIXTURE_TEXT)


FIXTURE_TEXT = """The Sync Verification Book

Chapter One — A Beginning

This is a test book created by the TO dual-profile sync verification. It exists only to prove that a book imported on one browser profile travels through the cloud and lands, whole, on a second independent profile.

The quick brown fox jumps over the lazy dog. Pack my box with five dozen liquor jugs. How vexingly quick daft zebras jump.

Chapter Two — The Middle

Every paragraph in this file is deliberately plain text so the typesetter has an easy job and the full-text asset stays small. The reader should still paginate it into several pages so that a non-trivial reading position can be saved and restored.

Sphinx of black quartz, judge my vow. The five boxing wizards jump quickly. Bright vixens jump; dozy fowl quack.

Chapter Three — The End

When this text appears on the second device, with the same reading position and the same content, the book-sync wiring is proven to work end to end. Anything less is a gap in the last mile.

Final paragraph: jackdaws love my big sphinx of quartz. The end.
"""

RESULTS = []
ERR_A, ERR_B = [], []


def check(name, ok, detail=""):
    RESULTS.append((name, bool(ok), detail))
    print(f"{'PASS' if ok else 'FAIL'} | {name} | {detail}", flush=True)


def api(path, token=None):
    req = urllib.request.Request(BASE + path)
    if token:
        req.add_header("Authorization", f"Bearer {token}")
    with urllib.request.urlopen(req) as r:
        return json.loads(r.read())


def own_api_only(urls):
    """Only same-origin folio API calls (analytics domains are not folio API)."""
    return [u for u in urls if u.startswith(BASE + "/api/")]


def idb(page, js):
    # indexedDB.databases() first: a bare open() would CREATE an empty v1 db
    # with no stores and poison the app's own upgrade path.
    return page.evaluate(
        """(arg) => new Promise((resolve, reject) => {
            indexedDB.databases().then((dbs) => {
                if (!dbs.some((d) => d.name === arg.db)) return resolve(null);
                const req = indexedDB.open(arg.db);
                req.onerror = () => reject(req.error);
                req.onsuccess = () => {
                    const db = req.result;
                    try {
                        if (!db.objectStoreNames.contains(arg.store)) return resolve(null);
                        const tx = db.transaction(arg.store, 'readonly');
                        const q = tx.objectStore(arg.store)[arg.op](arg.key);
                        q.onsuccess = () => resolve(q.result);
                        q.onerror = () => reject(q.error);
                    } catch (e) { resolve(null); }
                };
            });
        })""",
        js,
    )


def idb_books(page):
    return idb(page, {"db": "folio-library", "store": "books", "op": "getAll", "key": None})


def wait_for(fn, timeout=60, interval=1.0, desc=""):
    t0 = time.time()
    while time.time() - t0 < timeout:
        v = fn()
        if v:
            return v
        time.sleep(interval)
    raise TimeoutError(f"wait_for timed out ({timeout}s): {desc}")


def get_token(page):
    raw = page.evaluate("localStorage.getItem('auth.session')")
    if not raw:
        return None
    try:
        return json.loads(raw).get("token") or json.loads(raw)
    except Exception:
        return raw.strip('"')


def open_settings_cloud(page):
    for _ in range(3):
        if page.locator(".cloud-sync").count() and page.locator(".cloud-sync").first.is_visible():
            return
        page.click("#settings-btn")
        try:
            page.wait_for_selector(".cloud-sync", timeout=5000)
            return
        except Exception:
            continue
    page.wait_for_selector(".cloud-sync", timeout=10000)


def enable_sync_and_auth(page, create):
    open_settings_cloud(page)
    sw = page.locator(".cloud-sync button.switch[role=switch]")
    if sw.get_attribute("aria-checked") != "true":
        sw.click()
        page.wait_for_selector(".cloud-sync .cloud-field input[type=text]", timeout=8000)
    page.fill(".cloud-sync .cloud-field input[type=text]", USER)
    page.fill(".cloud-sync .cloud-field input[type=password]", PW)
    label = "Create account" if create else "Sign in"
    wanted = "/api/auth/register" if create else "/api/auth/login"
    for attempt in range(3):
        try:
            with page.expect_response(lambda r: wanted in r.url, timeout=8000) as resp_info:
                page.click(f".cloud-sync button:has-text('{label}')")
            resp = resp_info.value
            if resp.status < 300:
                break
        except Exception:
            if attempt == 2:
                page.screenshot(path=os.environ.get("FOLIO_E2E_SHOTS", ".") + "/auth-fail.png")
                print("AUTH DEBUG html:", page.locator(".cloud-sync").inner_html()[:800], flush=True)
                raise
    wait_signed_in(page)
    
    
def wait_signed_in(page):
    """Tolerate the post-auth 'pull' reload: wait for a stored session, then
    reopen settings (the reload closes it) and confirm the signed-in panel."""
    wait_for(lambda: get_token(page), timeout=20, desc="auth.session token")
    page.wait_for_load_state("networkidle")
    open_settings_cloud(page)
    page.wait_for_selector(".cloud-sync p.cloud-hint:has-text('Signed in as')", timeout=15000)


def main():
    ensure_fixture()
    with sync_playwright() as p:
        tmpA = tempfile.mkdtemp(prefix="folio-profA-")
        tmpB = tempfile.mkdtemp(prefix="folio-profB-")
        errorsA, errorsB = ERR_A, ERR_B

        def err_hook(bucket):
            def h(msg):
                if msg.type == "error" and "tongji" not in (msg.text or "") and "favicon" not in (msg.text or ""):
                    bucket.append(msg.text)
            return h

        # ---------------- Phase C0: cold start, sync OFF ----------------
        ctxA = p.chromium.launch_persistent_context(tmpA, headless=True, locale="en-US",
                                                    viewport={"width": 1440, "height": 900})
        pageA = ctxA.pages[0] if ctxA.pages else ctxA.new_page()
        pageA.on("console", err_hook(errorsA))
        pageA.on("pageerror", lambda e: errorsA.append(str(e)))
        api_reqs = []
        pageA.on("request", lambda r: api_reqs.append(r.url) if "/api/" in r.url else None)
        pageA.goto(BASE + "/?dev")
        pageA.wait_for_load_state("networkidle")
        pageA.wait_for_timeout(2500)
        check("C0 cold-start sync-off makes zero /api requests", len(own_api_only(api_reqs)) == 0,
              f"folio api={own_api_only(api_reqs)} (analytics excluded: {[u for u in api_reqs if not u.startswith(BASE)]})")

        # ---------------- Phase C1: enable sync + register ----------------
        api_reqs.clear()
        enable_sync_and_auth(pageA, create=True)
        pageA.wait_for_timeout(4000)
        token = get_token(pageA)
        folio_reqs = own_api_only(api_reqs)
        saw_manifest = any("/api/books/sync/manifest" in u for u in folio_reqs)
        check("C1 login triggers book-sync engine (manifest request seen)", saw_manifest,
              f"folio api={sorted(set(u.split('18088')[-1] for u in folio_reqs))}")
        check("C1b session token present", bool(token))

        # ---------------- Phase C2: mid-session add (PO B1 repro) ----------------
        pageA.set_input_files("#file-input", TXT)
        book = wait_for(lambda: (idb_books(pageA) or [None])[0], timeout=120, desc="book in folio-library")
        book_id = book["id"]
        time.sleep(15)  # PO repro waited 12s+
        man = api("/api/books/sync/manifest", token)["books"]
        check("C2 mid-session add pushes book without reload (spec: debounce after change)",
              any(b.get("clientBookId") == book_id for b in man),
              f"after 15s manifest clientBookIds={[b.get('clientBookId') for b in man]}")

        # open the book: generates folio-text full text, then set a reading position
        pageA.evaluate(f"window.folio.openBookById({json.dumps(book_id)})")
        wait_for(lambda: pageA.evaluate("window.folio.reader && window.folio.reader.isOpen"), timeout=30, desc="reader open")
        wait_for(lambda: idb(pageA, {"db": "folio-text", "store": "text", "op": "get", "key": book_id}),
                 timeout=120, desc="folio-text full text")
        npages = pageA.evaluate("window.folio.reader.meta.pages")
        target_page = min(6, max(2, npages - 1))
        pageA.evaluate(f"window.folio.reader.goToPage({target_page})")
        pageA.wait_for_timeout(2500)
        pageA.evaluate("window.folio.reader.close()")
        pageA.wait_for_timeout(1500)
        local_spread = [b for b in (idb_books(pageA) or []) if b.get("id") == book_id][0].get("spread")
        check("C2b reading position set locally", local_spread not in (None, 0),
              f"pages={npages} target_page={target_page} spread={local_spread}")

        # ---------------- Phase C3: reload -> cold-start push ----------------
        pageA.reload()
        pageA.wait_for_load_state("networkidle")

        def book_on_server():
            m = api("/api/books/sync/manifest", token)["books"]
            hit = [b for b in m if b.get("clientBookId") == book_id and not b.get("deletedAt")]
            return hit[0] if hit else None

        srv = wait_for(book_on_server, timeout=30, desc="book manifest after reload")
        check("C3 reload pushes book manifest", srv is not None, f"server id={srv['id']} fp={srv['fingerprint'][:19]}")
        srv_id = srv["id"]

        def full_assets():
            ks = {a["kind"] for a in api(f"/api/books/{srv_id}/assets", token)["assets"]}
            return ks if {"original", "converted_pdf", "typeset_map", "full_text"} <= ks else None

        kinds = wait_for(full_assets, timeout=60, desc="all asset kinds uploaded")
        check("C3b assets uploaded (original/converted/typeset_map/full_text)", bool(kinds), f"kinds={sorted(kinds)}")
        st = api(f"/api/books/{srv_id}/state", token)
        check("C3c state document exists", isinstance(st.get("settings"), dict) and isinstance(st.get("readingState"), dict),
              f"state keys={list(st.keys())}")

        # byte-level: original asset round-trips the exact TXT
        req = urllib.request.Request(BASE + f"/api/books/{srv_id}/assets/original")
        req.add_header("Authorization", f"Bearer {token}")
        orig = urllib.request.urlopen(req).read()
        local_txt = open(TXT, "rb").read()
        check("C3d original asset bytes == uploaded TXT", orig == local_txt, f"{len(orig)} vs {len(local_txt)} bytes")

        # ---------------- Phase C4: reading position pushed ----------------
        def spread_on_server():
            s = api(f"/api/books/{srv_id}/state", token)
            return (s.get("readingState") or {}).get("spread")

        ok_spread = wait_for(lambda: spread_on_server() == local_spread and local_spread is not None,
                             timeout=30, desc="server spread == local spread")
        check("C4 reading position pushed (spread LWW)", bool(ok_spread),
              f"local spread={local_spread} server={spread_on_server()}")
        ctxA.close()

        # ---------------- Phase C5: second fresh profile ----------------
        ctxB = p.chromium.launch_persistent_context(tmpB, headless=True, locale="en-US",
                                                    viewport={"width": 1440, "height": 900})
        pageB = ctxB.pages[0] if ctxB.pages else ctxB.new_page()
        pageB.on("console", err_hook(errorsB))
        pageB.on("pageerror", lambda e: errorsB.append(str(e)))
        api_reqs_b = []
        pageB.on("request", lambda r: api_reqs_b.append(r.url) if "/api/" in r.url else None)
        pageB.goto(BASE + "/?dev")
        pageB.wait_for_load_state("networkidle")
        pageB.wait_for_timeout(2500)
        check("C5a profile-B cold start sync-off: zero /api requests", len(own_api_only(api_reqs_b)) == 0,
              f"folio api={own_api_only(api_reqs_b)}")

        enable_sync_and_auth(pageB, create=False)
        book_b = wait_for(lambda: (idb_books(pageB) or [None])[0], timeout=60, desc="book pulled to profile B")
        check("C5b book pulled to second profile", book_b and book_b.get("id") == book_id,
              f"title={book_b.get('title')!r} id match={book_b.get('id') == book_id}")
        books_b = idb_books(pageB)
        check("C5c no duplicate books on second profile", len(books_b) == 1, f"count={len(books_b)}")
        made = idb(pageB, {"db": "folio-library", "store": "files", "op": "get", "key": book_id})
        # IDB Blobs cross evaluate() as empty dicts; assert presence, not truthiness.
        has_src = bool(made) and (made.get("src") is not None or made.get("blob") is not None)
        check("C5d original/converted file restored on second profile", has_src,
              f"files keys={sorted(made.keys()) if made else None}")
        text_b = idb(pageB, {"db": "folio-text", "store": "text", "op": "get", "key": book_id})
        check("C5e full text restored on second profile", bool(text_b))
        check("C5f reading position restored on second profile", book_b.get("spread") == local_spread,
              f"spread={book_b.get('spread')} expected={local_spread}")

        # open the book on profile B: content actually readable
        pageB.reload()
        pageB.wait_for_load_state("networkidle")
        wait_for(lambda: pageB.evaluate(
            f"window.folio && (window.folio.metas || []).some((m) => m.id === {json.dumps(book_id)})"),
            timeout=30, desc="pulled book in shelf metas on B")
        pageB.evaluate(f"window.folio.openBookById({json.dumps(book_id)})")
        try:
            opened = wait_for(lambda: pageB.evaluate("window.folio.reader && window.folio.reader.isOpen"),
                              timeout=60, desc="reader open on B")
        except TimeoutError:
            diag = pageB.evaluate("""() => ({ pending: window.folio.pending, entries: window.folio.shelf.entries.length,
                front: window.folio.shelf.front, selected: window.folio.shelf.selected,
                readerOpen: window.folio.reader.isOpen })""")
            print("C5g DIAG:", diag, "consoleB:", errorsB[:5], flush=True)
            pageB.screenshot(path=os.environ.get("FOLIO_E2E_SHOTS", ".") + "/profileB-open-fail.png")
            raise
        pageB.wait_for_timeout(2000)
        here = pageB.evaluate("window.folio.reader.pageHere ? window.folio.reader.pageHere() : null")
        check("C5g pulled book opens in reader on second profile", bool(opened), f"pageHere={here}")

        # ---------------- Phase C6: G1 i18n paper labels ----------------
        pageB.click("#settings-btn")
        pageB.wait_for_timeout(1200)
        content = pageB.content()
        raw_keys = re.findall(r"paper\.(weight|tooth|sheen|shade|age|wear)", content)
        # open the paper/look editor if present in this panel; check visible text
        visible = pageB.inner_text("body")
        has_localized = all(w in visible for w in ["Weight", "Tooth", "Sheen"])
        check("C6 no raw paper.* keys in settings UI", len(raw_keys) == 0, f"raw_keys={raw_keys}")
        check("C6b paper slider labels localized (Weight/Tooth/Sheen visible)", has_localized)

        pageB.screenshot(path=os.environ.get("FOLIO_E2E_SHOTS", ".") + "/profileB-settings.png")
        ctxB.close()

        # ---------------- console errors ----------------
        check("E0 no console/page errors on profile A", len(errorsA) == 0, f"errors={errorsA[:3]}")
        check("E1 no console/page errors on profile B", len(errorsB) == 0, f"errors={errorsB[:3]}")

        shutil.rmtree(tmpA, ignore_errors=True)
        shutil.rmtree(tmpB, ignore_errors=True)

    failed = [r for r in RESULTS if not r[1]]
    print(f"\n==== {len(RESULTS) - len(failed)}/{len(RESULTS)} PASS ====")
    return 1 if failed else 0


def run():
    try:
        return main()
    except Exception as e:
        print(f"HARNESS ABORTED: {type(e).__name__}: {e}")
        print("consoleA:", ERR_A[:5])
        print("consoleB:", ERR_B[:5])
        done = len(RESULTS)
        failed = [r for r in RESULTS if not r[1]]
        print(f"\n==== partial: {done - len(failed)}/{done} PASS, aborted at next step ====")
        return 2


if __name__ == "__main__":
    sys.exit(run())
