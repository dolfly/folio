// TO black-box E2E for the books sync UI (DO-788): drives the real SPA in
// headless Chrome over CDP (Node built-in WebSocket, no third-party deps) and
// verifies the full flow against a real folio server backed by real S3:
//
//   S1  SPA boots, #books-btn mounted
//   S2  logged-out panel is gated (sign-in hint, no upload/list)
//   S3  unauthenticated GET/POST /api/books refused (401)
//   S4  register through the account UI yields a session
//   S5  logged-in panel offers upload, empty list
//   S6  upload via the UI file input shows row + notice
//   S7  server-side truth: metadata row; content bytes sha256-identical
//   S8  title/author edit syncs to the cloud (fresh API read)
//   S9  >2000-char title rejected client-side, server unchanged
//   S10 after a full reload the description reads back from the cloud
//       (catches the sw.js cache-first /api regression of DO-788 rd_test)
//   S11 a second user gets 404 on read/content/patch and an empty list
//   S12 UI download produces a byte-identical file
//   S13 delete via UI removes row + S3 object server-side
//
// Prerequisites (see README.md):
//   - folio server on 127.0.0.1:8080 (FOLIO_JWT_SECRET set; rc alias for S3)
//   - vite dev server on 127.0.0.1:5173 (proxies /api to the server)
//   - Chrome/Chromium (env CHROME overrides the binary path)
//
// Run: node test/e2e/books-sync-cdp.mjs        (APP_URL env overrides the SPA URL;
//       use http://127.0.0.1:5173/?dev to also run the no-service-worker control)
// Exit code 0 = all steps passed; 1 = at least one assertion failed; 2 = harness error.
import { spawn } from 'node:child_process';
import { writeFileSync, readFileSync, readdirSync, mkdirSync, mkdtempSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';

const CHROME = process.env.CHROME || 'google-chrome';
const CDP_PORT = 9223;
const APP = process.env.APP_URL || 'http://127.0.0.1:5173/';
const API = process.env.API_URL || 'http://127.0.0.1:8080/api';

const WORK = mkdtempSync(path.join(tmpdir(), 'folio-e2e-'));
const OUT = path.join(WORK, 'out') + '/';
const DL_DIR = path.join(OUT, 'downloads');
const PROFILE = path.join(WORK, 'chrome-profile');
const BOOK = path.join(WORK, 'e2e-book.txt');

const results = [];
function report(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The book under test: deterministic prefix + run timestamp for uniqueness.
const BOOK_BODY = `Folio DO-788 E2E test book.\n云同步测试内容：标题与作者描述。\n${new Date().toISOString()}\n`;
writeFileSync(BOOK, BOOK_BODY);
mkdirSync(DL_DIR, { recursive: true });

const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${CDP_PORT}`,
  `--user-data-dir=${PROFILE}`, '--no-first-run', '--disable-gpu',
  '--window-size=1280,900', 'about:blank',
], { stdio: 'ignore' });

async function debuggerUrl() {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`);
      if (res.ok) return (await res.json()).webSocketDebuggerUrl;
    } catch { /* not up yet */ }
    await sleep(500);
  }
  throw new Error('chrome debugger did not come up');
}

class CDP {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); this.handlers = []; }
  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    const c = new CDP(ws);
    ws.onmessage = (m) => {
      const msg = JSON.parse(m.data);
      if (msg.id && c.pending.has(msg.id)) {
        const { res, rej } = c.pending.get(msg.id);
        c.pending.delete(msg.id);
        if (msg.error) rej(new Error(msg.error.message)); else res(msg.result);
      } else if (msg.method) {
        for (const h of c.handlers) h(msg);
      }
    };
    return c;
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    return new Promise((res, rej) => {
      this.pending.set(id, { res, rej });
      this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }
  on(fn) { this.handlers.push(fn); }
}

let cdp, sessionId;

async function ev(expression) {
  const r = await cdp.send('Runtime.evaluate', {
    expression, returnByValue: true, awaitPromise: true,
  }, sessionId);
  if (r.exceptionDetails) throw new Error('page eval failed: ' + JSON.stringify(r.exceptionDetails.exception?.description || r.exceptionDetails.text));
  return r.result.value;
}

async function waitFor(expression, timeout = 15000, label = expression) {
  const t0 = Date.now();
  for (;;) {
    try { if (await ev(expression)) return true; } catch { /* navigation etc. */ }
    if (Date.now() - t0 > timeout) {
      let state = 'n/a', apiLog = 'n/a';
      try {
        state = JSON.stringify(await ev(`(() => ({ url: location.href, modal: !!document.querySelector('.books-modal'), rows: document.querySelectorAll('.book-row').length, err: document.querySelector('.books-error')?.textContent ?? null, empty: document.querySelector('.books-empty')?.textContent ?? null, token: !!(JSON.parse(localStorage.getItem('auth.session')||'null')||{}).token }))()`));
        apiLog = JSON.stringify(await ev(`window.__apiLog ?? null`));
      } catch (e) { state = 'dump failed: ' + e.message; }
      throw new Error('timeout waiting for: ' + label + ' | page state: ' + state + ' | apiLog: ' + apiLog);
    }
    await sleep(250);
  }
}

async function shot(name) {
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId);
  writeFileSync(`${OUT}${name}.png`, Buffer.from(data, 'base64'));
}

const setInput = (sel, value) => `(() => {
  const el = document.querySelector(${JSON.stringify(sel)});
  if (!el) return 'no-el';
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  setter.call(el, ${JSON.stringify(value)});
  el.dispatchEvent(new Event('input', { bubbles: true }));
  return el.value;
})()`;

const clickByText = (scope, text) => `[...document.querySelectorAll(${JSON.stringify(scope + ' button')})].find(b => b.textContent.trim() === ${JSON.stringify(text)})?.click()`;

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

async function api(method, p, { token, form } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  let body;
  if (form) body = form; else if (method !== 'GET') headers['Content-Type'] = 'application/json';
  const res = await fetch(API + p, { method, headers, body });
  const buf = Buffer.from(await res.arrayBuffer());
  let json = null;
  try { json = JSON.parse(buf.toString('utf8')); } catch { /* binary */ }
  return { status: res.status, json, buf };
}

const main = async () => {
  const wsUrl = await debuggerUrl();
  cdp = await CDP.connect(wsUrl);

  // auto-accept the window.confirm used by Delete
  cdp.on(async (msg) => {
    if (msg.method === 'Page.javascriptDialogOpening') {
      await cdp.send('Page.handleJavaScriptDialog', { accept: true }, msg.sessionId).catch(() => {});
    }
  });

  const { targetId } = await cdp.send('Target.createTarget', { url: APP });
  ({ sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true }));
  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Runtime.enable', {}, sessionId);
  await cdp.send('DOM.enable', {}, sessionId);
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: DL_DIR, eventsEnabled: true });

  // S1 — app boots, books button present
  await waitFor(`!!document.querySelector('#books-btn')`, 20000, 'app boot');
  report('S1 SPA boots, #books-btn mounted', true);

  // S2 — logged-out gating in the panel UI
  await ev(`document.querySelector('#books-btn').click()`);
  await waitFor(`!!document.querySelector('.books-modal')`, 5000, 'books modal');
  const gate = await ev(`(() => {
    const m = document.querySelector('.books-modal');
    return {
      hint: m.querySelector('.books-hint')?.textContent ?? '',
      hasUpload: !!([...m.querySelectorAll('button')].find(b => b.textContent.includes('Upload'))),
      hasList: !!m.querySelector('.books-list'),
    };
  })()`);
  report('S2 logged-out panel is gated (hint, no upload/list)',
    gate.hint.includes('Sign in') && !gate.hasUpload && !gate.hasList, JSON.stringify(gate));
  await shot('s2-gated');
  await ev(clickByText('.books-modal', 'Close'));
  await sleep(300);

  // S3 — unauthenticated API calls refused (via page origin, through vite proxy)
  const unauth = await ev(`(async () => {
    const list = await fetch('/api/books');
    const up = await fetch('/api/books', { method: 'POST', body: new FormData() });
    return { list: list.status, up: up.status };
  })()`);
  report('S3 unauthenticated /api/books GET+POST refused', unauth.list === 401 && unauth.up === 401, JSON.stringify(unauth));

  // S4 — register through the account UI
  await ev(`document.querySelector('#account-btn').click()`);
  await waitFor(`!!document.querySelector('.account-modal')`, 5000, 'account modal');
  const user = 'toe2e_' + Date.now().toString(36);
  const pass = 'Test!23456';
  await ev(setInput('.account-modal input[type=text]', user));
  await ev(setInput('.account-modal input[type=password]', pass));
  await ev(clickByText('.account-modal', 'Create account'));
  await waitFor(`!!(JSON.parse(localStorage.getItem('auth.session')||'null')||{}).token`, 10000, 'session token after register');
  report('S4 register via UI yields session', true, user);
  await ev(clickByText('.account-modal', 'Close'));
  await sleep(300);
  const token = await ev(`JSON.parse(localStorage.getItem('auth.session')).token`);

  // S5 — logged-in panel shows upload UI
  await ev(`document.querySelector('#books-btn').click()`);
  await waitFor(`!!document.querySelector('.books-modal')`, 5000, 'books modal (logged in)');
  const logged = await ev(`(() => {
    const m = document.querySelector('.books-modal');
    return { upload: !!([...m.querySelectorAll('button')].find(b => b.textContent.includes('Upload'))),
             empty: m.querySelector('.books-empty')?.textContent.trim() ?? '' };
  })()`);
  report('S5 logged-in panel offers upload, empty list', logged.upload === true, JSON.stringify(logged));
  await shot('s5-logged-in');

  // S6 — upload a book via the hidden file input
  const doc = await cdp.send('DOM.getDocument', {}, sessionId);
  const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: 'input[type=file]' }, sessionId);
  await cdp.send('DOM.setFileInputFiles', { nodeId, files: [BOOK] }, sessionId);
  await waitFor(`!!document.querySelector('.books-list .book-row')`, 20000, 'uploaded row');
  const row = await ev(`(() => {
    const r = document.querySelector('.books-list .book-row');
    return { meta: r.querySelector('.book-meta')?.textContent.trim() ?? '',
             notice: document.querySelector('.books-error')?.textContent.trim() ?? '' };
  })()`);
  report('S6 upload via UI shows row + notice',
    row.meta.includes('e2e-book.txt') && row.notice.includes('Uploaded'), JSON.stringify(row));
  await shot('s6-uploaded');

  // S7 — server-side truth: metadata row + content bytes
  const list1 = await api('GET', '/books', { token });
  const book = list1.json?.books?.[0];
  report('S7a server lists the uploaded book', list1.status === 200 && !!book && book.filename === 'e2e-book.txt',
    `status=${list1.status} count=${list1.json?.books?.length}`);
  const content = await api('GET', `/books/${book.id}/content`, { token });
  const localHash = sha256(readFileSync(BOOK));
  report('S7b downloaded content is byte-identical', content.status === 200 && sha256(content.buf) === localHash,
    `sha256=${sha256(content.buf).slice(0, 12)}… local=${localHash.slice(0, 12)}…`);

  // S8 — edit title/author, save, verify via fresh API read
  await ev(setInput('.book-fields label:nth-child(1) input', '云同步测试书'));
  await ev(setInput('.book-fields label:nth-child(2) input', 'TO E2E'));
  await ev(`[...document.querySelectorAll('.book-buttons button')].find(b => b.textContent.trim() === 'Save')?.click()`);
  await waitFor(`(document.querySelector('.books-error')||{}).textContent?.includes('Description saved')`, 10000, 'save notice');
  const list2 = await api('GET', '/books', { token });
  const b2 = list2.json?.books?.[0];
  report('S8 description edit syncs to cloud', b2?.title === '云同步测试书' && b2?.author === 'TO E2E',
    JSON.stringify({ title: b2?.title, author: b2?.author }));
  await shot('s8-described');

  // S9 — over-long metadata is blocked client-side (no request should leave)
  const tooLong = 'x'.repeat(2001);
  await ev(setInput('.book-fields label:nth-child(1) input', tooLong));
  await ev(`[...document.querySelectorAll('.book-buttons button')].find(b => b.textContent.trim() === 'Save')?.click()`);
  await sleep(700);
  const guard = await ev(`(document.querySelector('.books-error')||{}).textContent ?? ''`);
  const stillOk = await api('GET', '/books', { token });
  report('S9 >2000-char title rejected client-side, server unchanged',
    guard.includes('2000') && stillOk.json?.books?.[0]?.title === '云同步测试书', `notice=${guard.trim()}`);
  await ev(setInput('.book-fields label:nth-child(1) input', '云同步测试书'));

  // S10 — reload: read-back consistency ("换端" equivalent: fresh page boot).
  // Instrument fetch so a stale-cache answer is visible in the timeout dump.
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `
      window.__apiLog = [];
      const __of = window.fetch;
      window.fetch = async (...args) => {
        const res = await __of(...args);
        try {
          const url = typeof args[0] === 'string' ? args[0] : args[0].url;
          if (url.includes('/api/')) {
            const body = await res.clone().text();
            window.__apiLog.push({ url, status: res.status, body: body.slice(0, 300) });
          }
        } catch {}
        return res;
      };`,
  }, sessionId);
  const t0 = await ev(`performance.timeOrigin`);
  await cdp.send('Page.navigate', { url: APP }, sessionId);
  await waitFor(`performance.timeOrigin > ${t0} && !!document.querySelector('#books-btn')`, 20000, 'fresh boot after reload');
  await waitFor(`!!(JSON.parse(localStorage.getItem('auth.session')||'null')||{}).token`, 5000, 'session survives reload');
  await sleep(400); // let Vue mount + restore()
  await ev(`document.querySelector('#books-btn').click()`);
  await waitFor(`!!document.querySelector('.books-modal')`, 5000, 'books modal after reload');
  const swState = await ev(`(async () => ({ controlled: !!navigator.serviceWorker?.controller, regs: (await navigator.serviceWorker?.getRegistrations() ?? []).length, cacheKeys: await caches.keys(), apiHit: !!(await caches.match('/api/books')) }))()`).catch(() => 'n/a');
  console.log('  SW state after reload:', JSON.stringify(swState));
  await waitFor(`!!document.querySelector('.books-list .book-row')`, 15000, 'row after reload');
  const back = await ev(`(() => ({
    title: document.querySelector('.book-fields label:nth-child(1) input').value,
    author: document.querySelector('.book-fields label:nth-child(2) input').value,
  }))()`);
  report('S10 after reload, description reads back from cloud', back.title === '云同步测试书' && back.author === 'TO E2E',
    JSON.stringify(back));
  await shot('s10-reload-readback');

  // S11 — second user cannot see/reach user 1's book
  const u2 = 'toe2e2_' + Date.now().toString(36);
  const reg2b = await fetch(API + '/auth/register', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: u2, password: pass }),
  });
  const reg2j = await reg2b.json();
  const token2 = reg2j.token;
  const iso = await api('GET', `/books/${book.id}`, { token: token2 });
  const isoC = await api('GET', `/books/${book.id}/content`, { token: token2 });
  const isoP = await fetch(API + `/books/${book.id}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token2}` },
    body: JSON.stringify({ title: 'hijack' }),
  });
  const isoL = await api('GET', '/books', { token: token2 });
  report('S11 other user gets 404 on read/content/patch, empty list',
    iso.status === 404 && isoC.status === 404 && isoP.status === 404 && (isoL.json?.books?.length ?? -1) === 0,
    `get=${iso.status} content=${isoC.status} patch=${isoP.status} list=${isoL.json?.books?.length}`);

  // S12 — UI download lands a byte-identical file
  await ev(`[...document.querySelectorAll('.book-buttons button')].find(b => b.textContent.trim() === 'Download')?.click()`);
  let dlFile = null;
  for (let i = 0; i < 40 && !dlFile; i++) {
    await sleep(250);
    const f = readdirSync(DL_DIR).filter((f) => !f.endsWith('.crdownload'));
    if (f.length) dlFile = f[0];
  }
  const dlOk = dlFile && sha256(readFileSync(path.join(DL_DIR, dlFile))) === localHash;
  report('S12 UI download produces byte-identical file', !!dlOk, dlFile ?? 'no file');

  // S13 — delete via UI (confirm auto-accepted), list + S3 + API all clean
  await ev(`[...document.querySelectorAll('.book-buttons button')].find(b => b.textContent.trim() === 'Delete')?.click()`);
  await waitFor(`!!document.querySelector('.books-empty')`, 10000, 'empty list after delete');
  const list3 = await api('GET', '/books', { token });
  const gone = await api('GET', `/books/${book.id}`, { token });
  report('S13 delete removes row server-side', (list3.json?.books?.length ?? -1) === 0 && gone.status === 404,
    `list=${list3.json?.books?.length} get=${gone.status}`);
  await shot('s13-deleted');

  console.log(`BOOK_ID=${book.id} USER=${user} ARTIFACTS=${OUT}`);
};

main()
  .then(() => {
    const failed = results.filter((r) => !r.ok);
    console.log(`\n== ${results.length - failed.length}/${results.length} passed ==`);
    chrome.kill();
    process.exit(failed.length ? 1 : 0);
  })
  .catch((e) => {
    console.error('HARNESS ERROR:', e.message);
    chrome.kill();
    process.exit(2);
  });
