// The panel: every book, one book, one of your shelves, the settings. What a book is made of is shown as swatches of the
// real thing and as this very book's covers and spines.
import { ICON, nameIt } from './icons.js';
import { sectionsOf } from './arrange.js';
import { fromOf, pageOf, readTo } from './leaves.js';
import { BINDINGS, bindingKind, defaultBinding, setDefaultBinding } from './binding.js';
import { GSM_RANGE, PAPER_ORDER, PAPER_TYPES, fullSettings } from './paper.js';
import { SPINES } from './stamping.js';
import * as store from './store.js';
import { CLOTHS, CLOTH_NAMES } from './textures.js';
import { flagsOf } from './markers.js';
import { Numbers, fold } from './text.js';
import { $, books, choose, esc, field, fill, slider, typing, clearing } from './ui-common.js';
import { SKIN_TILES, coverPic, spinePic, spineSize, tile } from './ui-pictures.js';
import { t, getLocalePref, setLocalePref } from '../i18n';

const bytes = (n) => (n > 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n > 1e6 ? `${(n / 1e6).toFixed(n > 1e7 ? 0 : 1)} MB` : `${Math.max(1, Math.round((n || 0) / 1e3))} KB`);
const byTitle = (a, b) => (a.title || '').localeCompare(b.title || '', undefined, { sensitivity: 'base', numeric: true });
const read = (m) => (m.pages ? Math.min(100, Math.round((100 * readTo(m)) / m.pages)) : 0);

/** A bin that asks before it acts: ✓ does it, × doesn't. */
const binRow = (act, name, sure) => `<div class="confirm" data-ask="${act}">
  <button type="button" class="btn" data-act="${act}" aria-label="${name}" title="${name}">${ICON.trash}</button>
  <button type="button" class="btn red" data-act="${act}-yes" aria-label="${sure}" title="${sure}" hidden>${ICON.trash}${ICON.check}</button>
  <button type="button" class="btn" data-act="${act}-no" aria-label="${t('common.keep')}" hidden>${ICON.close}</button></div>`;
function ask(body, act, go) {
  const row = body.querySelector(`[data-ask="${act}"]`);
  const [bin, yes, no] = row.children;
  const open = (on) => {
    bin.hidden = on;
    yes.hidden = no.hidden = !on;
  };
  bin.addEventListener('click', () => open(true));
  no.addEventListener('click', () => open(false));
  yes.addEventListener('click', () => go(open));
}

export class PanelUI {
  initPanel() {
    const toggle = (id, mode, open) => $(id).addEventListener('click', () => (this.panelMode === mode ? this.closePanel() : open()));
    $('now-btn').addEventListener('click', () => {
      if (['index', 'bin', 'book'].includes(this.panelMode)) this.closePanel();
      else if (this.reading) this.openBook();
      else this.openIndex();
    });
    toggle('details-btn', 'details', () => this.openDetails(this.app.currentMeta()));
    toggle('type-btn', 'type', () => this.openType());
    toggle('settings-btn', 'settings', () => this.openSettings());
    $('panel-close').addEventListener('click', () => this.closePanel());
    // (a book's own head scrolls away: then its name stands beside the ×, on a strip of its own)
    this.panelBody.addEventListener('scroll', () => this.panel.toggleAttribute('data-scrolled', this.panelBody.scrollTop > 12), { passive: true });
    this.panel.addEventListener('keydown', (e) => e.key !== 'Escape' && e.target.matches('input, select') && e.stopPropagation());
  }

  openPanel(mode, name, html, tools = '') {
    if (!this.panel.contains(document.activeElement)) this.opener = this.app.tabbing ? document.activeElement : null;
    const inside = this.app.tabbing;
    this.closePopovers();
    this.panelMode = mode;
    this.panel.dataset.side = mode === 'index' || mode === 'book' || mode === 'bin' ? 'left' : 'right';
    this.panel.setAttribute('aria-label', name || t('details.aboutThisBook'));
    this.panel.toggleAttribute('data-bare', !name && !tools);
    $('panel-name').hidden = tools.includes('class="find"');
    $('panel-name').textContent = name;
    $('panel-tools').innerHTML = tools;
    this.panelBody.innerHTML = html;
    this.panel.hidden = false;
    this.panelBody.scrollTop = 0;
    this.panel.removeAttribute('data-scrolled');
    if (inside) this.panel.focus({ preventScroll: true });
    for (const [id, m] of [['now-btn', 'index'], ['now-btn', 'bin'], ['now-btn', 'book'], ['details-btn', 'details'], ['type-btn', 'type'], ['settings-btn', 'settings']]) if (id !== 'now-btn' || m === mode || m === 'index') $(id).setAttribute('aria-pressed', String(m === mode));
    if (this.app.onPanelModeChange) this.app.onPanelModeChange(mode);
    return this.panelBody;
  }

  closePanel() {
    const was = this.panelMode;
    if (this.panel.contains(document.activeElement)) document.activeElement.blur(); // (a name being typed is kept)
    this.panel.hidden = true;
    this.panelMode = null;
    if (this.opener && this.app.tabbing && this.opener.isConnected) this.opener.focus();
    this.opener = null;
    if (was === 'book') {
      this.app.reader.forgetThumbs();
      this.syncFinder();
    }
    for (const id of ['now-btn', 'details-btn', 'type-btn', 'settings-btn']) $(id).setAttribute('aria-pressed', 'false');
    if (this.app.onPanelModeChange) this.app.onPanelModeChange(null);
  }

  // ------------------------------------------------------------------ every book
  /** Tap one to go to it. With the ticks: tap several (or tick them all), and the bin takes them. */
  openIndex() {
    const app = this.app;
    const metas = app.sortedMetas();
    const cur = app.currentMeta();
    const body = this.openPanel(
      'index',
      books(metas.length),
      `<div class="confirm" id="bulk-confirm" style="margin:4px 0 12px" hidden><button type="button" class="btn red" data-act="yes" aria-label="${t('index.deleteThem')}">${ICON.trash}<b class="count"></b>${ICON.check}</button><button type="button" class="btn" data-act="no" aria-label="${t('index.keepThem')}">${ICON.close}</button></div>
       <ul class="rows books">${metas
         .map((m) => {
           const s = spineSize(app, m);
           const p = read(m);
           return `<li><button type="button" data-id="${esc(m.id)}" class="${cur && cur.id === m.id ? 'here' : ''}"><span class="tick" aria-hidden="true">${ICON.check}</span><span class="sp" aria-hidden="true"><i class="cloth" data-kind="${bindingKind(m.look)}" style="--w:${s.w};--h:${s.h};--c:${m.look.cloth}"></i></span><span class="w"><b>${esc(m.title)}</b>${m.author ? `<small>${esc(m.author)}</small>` : ''}</span>${p ? `<span class="ring" style="--p:${p}" role="img" aria-label="${t('index.percentRead', { p })}"></span>` : ''}</button></li>`;
         })
         .join('')}</ul>
       <div id="to-bin" class="to-bin" hidden><button type="button" class="btn" data-act="bin" aria-label="${t('index.removedBooks')}" title="${t('index.removedBooks')}">${ICON.trash}<b></b></button></div>`,
      `${field('f-books', t('reader.searchYourBooks'))}<button type="button" class="ib" data-act="delete" aria-label="${t('index.deleteTicked')}" title="${t('index.deleteTicked')}" hidden>${ICON.trash}<b class="count"></b></button>
       <label class="ib onto" data-act="onto" title="${t('index.ontoShelf')}" hidden>${ICON.shelf}<select id="f-onto" aria-label="${t('index.putTicked')}"></select></label>
       <button type="button" class="ib" data-act="all" aria-label="${t('index.tickAll')}" title="${t('index.tickAll')}" hidden>${ICON.all}</button>
       <button type="button" class="ib" data-act="select" aria-label="${t('index.tickSeveral')}" title="${t('index.tickSeveral')}" aria-pressed="false">${ICON.select}</button>`,
    );
    const list = body.querySelector('.rows');
    const here = list.querySelector('.here');
    if (here) here.scrollIntoView({ block: 'center' });
    store.goneBooks().then((gone) => {
      const row = body.querySelector('#to-bin');
      if (!row || !gone.length) return;
      row.hidden = false;
      row.querySelector('b').textContent = gone.length;
      row.firstElementChild.addEventListener('click', () => this.openBin());
    });
    const find = $('f-books');
    if (find) {
      clearing(find);
      find.addEventListener('input', () => {
        const words = fold(find.value).f.split(' ').filter(Boolean);
        const its = new Map(metas.map((m) => [m.id, fold(`${m.title} ${m.author || ''}`).f]));
        let n = 0;
        for (const b of list.querySelectorAll('[data-id]')) {
          const hit = words.every((w) => its.get(b.dataset.id).includes(w));
          b.parentElement.hidden = !hit;
          n += hit;
        }
        this.panel.querySelector('.find .n').textContent = words.length ? n : '';
      });
      typing(find, () => {
        const b = [...list.querySelectorAll('[data-id]')].find((x) => !x.parentElement.hidden);
        if (b && !on()) b.click();
        else find.blur();
      });
    }
    const picked = new Set();
    const act = (a) => this.panel.querySelector(`[data-act="${a}"]`);
    const on = () => list.classList.contains('selecting');
    const sync = () => {
      act('select').setAttribute('aria-pressed', String(on()));
      act('all').hidden = !on();
      if (find) find.parentElement.hidden = on();
      $('panel-name').hidden = !!find && !on();
      $('panel-name').textContent = books(on() ? [...list.children].filter((l) => !l.hidden).length : metas.length); // (after a search: those it left)
      act('delete').hidden = act('onto').hidden = !on() || !picked.size;
      this.panel.querySelectorAll('.count').forEach((c) => (c.textContent = picked.size || ''));
      list.querySelectorAll('[data-id]').forEach((b) => b.parentElement.classList.toggle('picked', picked.has(b.dataset.id)));
      if (!picked.size) $('bulk-confirm').hidden = true;
    };
    act('select').addEventListener('click', () => {
      list.classList.toggle('selecting');
      picked.clear();
      sync();
    });
    act('all').addEventListener('click', () => {
      // (after a search: the ones it left)
      const seen = metas.filter((m) => !list.querySelector(`[data-id="${CSS.escape(m.id)}"]`).parentElement.hidden);
      const every = picked.size === seen.length;
      picked.clear();
      if (!every) for (const m of seen) picked.add(m.id);
      sync();
    });
    const onto = $('f-onto');
    onto.innerHTML = `<option value="" selected disabled hidden></option>${app.shelves.map((s) => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('')}<option value="__new">${t('shelf.newShelf')}</option><option value="__none">${t('shelf.onNoShelf')}</option>`;
    onto.addEventListener('change', () => {
      const v = onto.value;
      const some = metas.filter((m) => picked.has(m.id));
      const s = v === '__new' ? app.createShelf('') : null;
      this.closePanel();
      app.shelve(some, s ? s.id : v === '__none' ? null : v);
      if (s) this.openShelfPanel({ shelfId: s.id, label: s.name }); // (to give it its name)
    });
    act('delete').addEventListener('click', () => {
      $('bulk-confirm').hidden = false;
      body.scrollTop = 0;
    });
    act('no').addEventListener('click', () => ($('bulk-confirm').hidden = true));
    act('yes').addEventListener('click', () => {
      const gone = metas.filter((m) => picked.has(m.id));
      this.closePanel();
      app.removeBooks(gone);
    });
    list.addEventListener('click', (e) => {
      const b = e.target.closest('[data-id]');
      if (!b) return;
      const { id } = b.dataset;
      if (on()) {
        if (!picked.delete(id)) picked.add(id);
        sync();
        return;
      }
      this.closePanel();
      if (app.reader.isOpen) app.openBookById(id);
      else app.selectBook(id);
    });
  }

  // ------------------------------------------------------------------ the bin
  async openBin() {
    const app = this.app;
    const gone = (await store.goneBooks()).sort((a, b) => b.gone - a.gone);
    if (!gone.length) return this.openIndex();
    const body = this.openPanel(
      'bin',
      t('index.bin'),
      `<ul class="rows books">${gone
        .map((m) => {
          const s = spineSize(app, m);
          return `<li><button type="button" data-id="${esc(m.id)}" aria-label="${t('index.bringBackBook', { title: m.title })}"><span class="sp" aria-hidden="true"><i class="cloth" data-kind="${bindingKind(m.look)}" style="--w:${s.w};--h:${s.h};--c:${m.look.cloth}"></i></span><span class="w"><b>${esc(m.title)}</b>${m.author ? `<small>${esc(m.author)}</small>` : ''}</span>${ICON.undo}</button></li>`;
        })
        .join('')}</ul><section>${binRow('empty', t('index.deleteForGood'), t('index.deleteForGood'))}</section>`,
    );
    body.querySelector('.rows').addEventListener('click', async (e) => {
      const b = e.target.closest('[data-id]');
      if (!b) return;
      b.disabled = true;
      await app.unbin([gone.find((m) => m.id === b.dataset.id)]);
      if (this.panelMode === 'bin') (gone.length > 1 ? this.openBin() : this.closePanel());
    });
    ask(body, 'empty', async () => {
      await app.emptyBin(0);
      this.openIndex();
    });
  }

  // ------------------------------------------------------------------ one of your shelves
  openShelfPanel(row) {
    this.shelfRow = row;
    const app = this.app;
    if (!row) return;
    const s = app.shelves.find((x) => x.id === row.shelfId);
    if (!s) {
      // the books that stand on no shelf yet: they can be given one
      const body = this.openPanel('shelf', t(row.label) || t('shelf.onNoShelf'), `<div class="card with"><input id="f-new" placeholder="${t('shelf.newShelf')}" aria-label="${t('shelf.nameOfNewShelf')}" autocomplete="off" enterkeyhint="done"><button type="button" class="ib" data-act="create" aria-label="${t('shelf.makeTheShelf')}">${ICON.plus}</button></div>`);
      const f = body.querySelector('#f-new');
      const make = () => {
        const v = f.value.trim();
        if (!v) return f.focus();
        const made = app.createShelf(v);
        this.openShelfPanel({ shelfId: made.id, label: made.name });
      };
      body.querySelector('[data-act="create"]').addEventListener('click', make);
      typing(f, make);
      return;
    }
    const secs = sectionsOf(app.metas, s.id);
    const nameOf = (id) => (app.shelves.find((x) => x.id === id) || {}).name || '';
    const body = this.openPanel(
      'shelf',
      s.name,
      `<section><div class="card"><input id="f-shelf-name" value="${esc(s.name)}" aria-label="${t('shelf.theShelfsName')}" autocomplete="off" enterkeyhint="done"></div></section>
       ${secs.length ? `<section><h3>${t('shelf.sections')}</h3><div class="card">${secs.map((x) => `<input data-sec="${esc(x)}" value="${esc(x)}" placeholder="${t('shelf.noSection')}" aria-label="${t('shelf.aSectionsName')}" autocomplete="off" enterkeyhint="done">`).join('')}</div></section>` : ''}
       <section><ul class="rows checks">${[...app.metas]
         .sort(byTitle)
         .map((m) => `<li><label><input type="checkbox" data-id="${esc(m.id)}"${m.shelf === s.id ? ' checked' : ''}><span class="tick" aria-hidden="true">${ICON.check}</span><span class="w">${esc(m.title)}</span>${m.shelf && m.shelf !== s.id ? `<span class="n">${esc(nameOf(m.shelf))}</span>` : ''}</label></li>`)
         .join('')}</ul></section>
       <section>${binRow('shelf', t('shelf.removeShelfKeep'), t('shelf.removeShelf'))}</section>`,
    );
    body.querySelectorAll('[data-sec]').forEach((f) => {
      typing(f);
      f.addEventListener('change', async () => {
        await app.renameSection(s.id, f.dataset.sec, f.value);
        f.dataset.sec = f.value.trim();
      });
    });
    const name = body.querySelector('#f-shelf-name');
    typing(name);
    name.addEventListener('change', () => {
      app.renameShelf(s.id, name.value);
      $('panel-name').textContent = s.name;
    });
    body.querySelectorAll('[type="checkbox"]').forEach((c) =>
      c.addEventListener('change', async () => {
        const m = app.metas.find((x) => x.id === c.dataset.id);
        if (!m) return;
        await app.setBookShelf(m, c.checked ? s.id : null);
        const n = c.parentElement.querySelector('.n');
        if (n) n.remove();
      }),
    );
    ask(body, 'shelf', async () => {
      this.closePanel();
      await app.deleteShelf(s.id);
    });
  }

  // ------------------------------------------------------------------ settings
  openSettings(tab = 'app') {
    const app = this.app;
    const lang = getLocalePref();
    const body = this.openPanel(
      'settings',
      t('settings.title'),
      `<div class="seg" role="tablist"><button type="button" role="tab" data-tab="app" aria-label="${t('settings.title')}">${ICON.settings}</button><button type="button" role="tab" data-tab="help" aria-label="${t('settings.howTo')}">${ICON.help}</button></div>
       <div data-pane="app">
         <section><h3>${t('cloudSync.title')}</h3><div id="cloud-sync-mount"></div></section>
         <section><h3>${t('settings.paper')}</h3><div id="pe-lib"></div></section>
         <section><div class="line"><span>${t('settings.wearsAsYouRead')}</span><button type="button" class="switch" id="st-wear" role="switch" aria-checked="${app.livingWear}" aria-label="${t('settings.wearsAsYouReadHint')}"></button></div>
         <div class="line"><span>${t('settings.strongShineThrough')}</span><button type="button" class="switch" id="st-through" role="switch" aria-checked="${app.strongThrough}" aria-label="${t('settings.strongShineThroughHint')}"></button></div></section>
         <section><h3>${t('settings.newBooks')}</h3><div class="kinds" id="st-bind" role="radiogroup" aria-label="${t('settings.bindingForNewBooks')}">${this.kinds(defaultBinding(), '#6b2238')}</div></section>
         <section><h3>${t('settings.language')}</h3><div class="kinds lang" id="st-lang" role="radiogroup" aria-label="${t('settings.language')}"><button type="button" role="radio" data-lang="auto" aria-checked="${lang === 'auto'}">${t('settings.languageAuto')}</button><button type="button" role="radio" data-lang="zh-CN" aria-checked="${lang === 'zh-CN'}">${t('settings.languageZh')}</button><button type="button" role="radio" data-lang="en-US" aria-checked="${lang === 'en-US'}">${t('settings.languageEn')}</button></div></section>
         <section><div class="line"><span>${t('settings.storage')}</span><span class="quiet" id="st-storage"></span></div><div class="meter"><i id="st-bar"></i></div><div class="line" style="margin-top:6px"><span>${t('settings.backup')}</span><span style="display:flex"><button type="button" class="ib" id="st-save" aria-label="${t('settings.saveEverything')}" title="${t('settings.saveEverything')}"${app.metas.length ? '' : ' disabled'}>${ICON.keep}</button><button type="button" class="ib" id="st-back" aria-label="${t('settings.bringBackupBack')}" title="${t('settings.bringBackupBack')}">${ICON.restore}</button></span></div><p class="quiet" id="st-keep" hidden>${t('settings.addToHomeScreen')}</p></section>
       </div>
       <div data-pane="help">${HOW}</div>`,
    );
    this.tabs(body, tab);
    this.mountPaperEditor(body.querySelector('#pe-lib'), app.libraryPaper, (st, final) => app.setLibraryPaper(st, { final }));
    const wear = body.querySelector('#st-wear');
    wear.addEventListener('click', () => {
      app.setLivingWear(!app.livingWear);
      wear.setAttribute('aria-checked', String(app.livingWear));
    });
    const through = body.querySelector('#st-through');
    through.addEventListener('click', () => {
      app.setStrongThrough(!app.strongThrough);
      through.setAttribute('aria-checked', String(app.strongThrough));
    });
    body.querySelector('#st-save').addEventListener('click', () => app.backUp());
    body.querySelector('#st-back').addEventListener('click', () => $('backup-input').click());
    const bind = body.querySelector('#st-bind');
    bind.addEventListener('click', (e) => {
      const b = e.target.closest('[data-material]');
      if (!b) return;
      setDefaultBinding(b.dataset.material);
      choose(bind, 'material', b.dataset.material);
    });
    const langBox = body.querySelector('#st-lang');
    langBox.querySelectorAll('[data-lang]').forEach((b) =>
      b.addEventListener('click', () => {
        setLocalePref(b.dataset.lang);
        choose(langBox, 'lang', b.dataset.lang);
      }),
    );
    const { storage } = navigator;
    Promise.all([storage && storage.estimate ? storage.estimate() : null, storage && storage.persisted ? storage.persisted() : null])
      .then(([est, kept]) => {
        if (est && est.usage != null) {
          body.querySelector('#st-storage').textContent = est.quota ? t('settings.storageOf', { used: bytes(est.usage), quota: bytes(est.quota) }) : bytes(est.usage);
          if (est.quota) body.querySelector('#st-bar').style.width = `${Math.max(1, (100 * est.usage) / est.quota).toFixed(1)}%`;
        }
        // (the one thing that has to be said: the browser may clear it all unless the app is on the Home Screen)
        body.querySelector('#st-keep').hidden = kept !== false;
      })
      .catch(() => {});
  }

  tabs(body, tab, then) {
    const show = (t) => {
      choose(body, 'tab', t, 'aria-selected');
      body.querySelectorAll('[data-pane]').forEach((p) => (p.hidden = p.dataset.pane !== t));
      if (then) then(t);
    };
    body.querySelectorAll('[data-tab]').forEach((b) => b.addEventListener('click', () => show(b.dataset.tab)));
    show(tab);
  }

  kinds(now, cloth) {
    return Object.entries(BINDINGS)
      .map(([k, b]) => `<button type="button" role="radio" class="pic cloth" data-material="${k}" data-kind="${k}" style="--c:${cloth}" aria-checked="${k === now}" aria-label="${t(b.label)}" title="${t(b.label)}"></button>`)
      .join('');
  }

  // ------------------------------------------------------------------ paper
  /**
   * What a book is printed on, for the library (Settings) or one book (its details): the sheet, then what may be changed
   * about it. onChange(settings, final): final=false while a slider moves (an open book shows it at once).
   */
  mountPaperEditor(host, settings, onChange, more = null) {
    const all = more && !PAPER_ORDER.includes(more) ? [more, ...PAPER_ORDER] : PAPER_ORDER; // (what its style is written on, papyrus say)
    const s = fullSettings(settings);
    const own = fullSettings({ type: s.type });
    // weight on a logarithmic scale (20 … 300 g/m²), the rest 0 … 1
    const [g0, g1] = GSM_RANGE;
    const pos = (k, v) => (k === 'gsm' ? Math.log(v / g0) / Math.log(g1 / g0) : v);
    const val = (k, p) => (k === 'gsm' ? Math.round(g0 * Math.pow(g1 / g0, p)) : Math.round(p * 100) / 100);
    const said = (k) => (k === 'gsm' ? `${Math.round(s.gsm)} g` : '');
    const row = (k, name) => slider({ k, min: 0, max: 1, step: 0.005, value: pos(k, s[k]), name, from: `<span>${name}</span>`, to: `<span data-v="${k}">${said(k)}</span>` }).replace('</span><span data-v', `<i style="left:calc(13px + (100% - 26px) * ${pos(k, own[k]).toFixed(4)})"></i></span><span data-v`);
    host.innerHTML = `<div class="papers" role="radiogroup" aria-label="${t('settings.paper')}">${all.map((k) => `<button type="button" role="radio" data-ptype="${k}" aria-checked="${k === s.type}"><span class="pic" style="${PAPER_ORDER.includes(k) ? tile('papers', PAPER_ORDER.indexOf(k), PAPER_ORDER.length) : tile('skins', SKIN_TILES.indexOf(k), SKIN_TILES.length).replace(/100%;/, 'auto;')}"></span><small>${t(PAPER_TYPES[k].label)}</small></button>`).join('')}
      <button type="button" class="ib" data-act="pe-reset" aria-label="${t('settings.asItCame', { label: t(PAPER_TYPES[s.type].label) })}" title="${t('settings.asItCame', { label: t(PAPER_TYPES[s.type].label) })}" style="justify-self:center;align-self:center">${ICON.reset}</button></div>
      ${row('gsm', t('settings.weight'))}${row('surface', t('settings.tooth'))}${row('sheen', t('settings.sheen'))}${row('shade', t('settings.shade'))}${row('age', t('settings.age'))}${row('wear', t('settings.wear'))}`;
    host.querySelectorAll('input[type="range"]').forEach((f) => {
      const { k } = f.dataset;
      f.addEventListener('input', () => {
        s[k] = val(k, parseFloat(f.value));
        // close to the paper's own value it falls into place, so that is easy to find again
        if (Math.abs(parseFloat(f.value) - pos(k, own[k])) < 0.012) s[k] = own[k];
        fill(f);
        host.querySelector(`[data-v="${k}"]`).textContent = said(k);
        onChange({ ...s }, false);
      });
      f.addEventListener('change', () => onChange({ ...s }, true));
    });
    const next = (st) => {
      this.mountPaperEditor(host, st, onChange, more);
      onChange(fullSettings(st), true);
    };
    host.querySelectorAll('[data-ptype]').forEach((b) =>
      b.addEventListener('click', () => {
        // another sheet comes with its own weight, tooth, sheen and shade; the book's age and wear stay
        if (b.dataset.ptype !== s.type) next({ type: b.dataset.ptype, age: s.age, wear: s.wear });
      }),
    );
    host.querySelector('[data-act="pe-reset"]').addEventListener('click', () => next({ type: s.type }));
  }

  // ------------------------------------------------------------------ one book
  async openDetails(meta) {
    if (!meta) return;
    this.detailsMeta = meta;
    const app = this.app;
    const reading = app.reader.isOpen && app.reader.meta && app.reader.meta.id === meta.id;
    const spread = reading ? app.reader.s : meta.spread || 0;
    const page = pageOf(fromOf(meta), meta.pages, spread);
    // (an open book has its contents and notes in a panel of their own: ui-book.js)
    const outline = reading ? [] : (meta.outline || []).slice(0, 400);
    let here = -1;
    outline.forEach((o, i) => o.page && o.page <= page + 1 && (here = i));
    const flags = reading ? [] : flagsOf(meta);
    const nums = new Numbers(meta);
    const { look } = meta;
    const go = spread ? t('reader.goOnReadingAt', { page: nums.name(page) }) : t('reader.openTheBook');

    const body = this.openPanel(
      'details',
      '',
      `<div class="this-book"><div id="d-cover"></div><div><h1>${esc(meta.title)}</h1>${meta.author ? `<p>${esc(meta.author)}</p>` : ''}</div></div>
       <div class="goon">${reading ? '' : `<button type="button" class="btn main" data-act="open" aria-label="${go}" title="${go}">${ICON.open}${spread ? nums.name(page) : ''}</button>`}<div class="meter"><i style="width:${read({ ...meta, spread })}%"></i></div><span class="quiet">${reading ? `${nums.name(page)} / ` : ''}${reading ? nums.name(meta.pages) : meta.pages}</span></div>
       <div class="seg" role="tablist" style="margin-top:22px"${reading ? ' hidden' : ''}><button type="button" role="tab" data-tab="reading" aria-label="${t('details.contentsAndMarks')}" title="${t('details.contentsAndMarks')}">${ICON.index}</button><button type="button" role="tab" data-tab="book" aria-label="${t('details.theBookItself')}" title="${t('details.theBookItself')}">${ICON.book}</button></div>
       <div data-pane="reading">
         <section id="d-flags"${flags.length ? '' : ' hidden'}><div class="chips">${flags.map((f) => `<button type="button" class="strip" data-page="${f.page}" aria-label="${t('details.bookmarkPage', { page: f.label })}">${esc(f.name || f.label)}</button>`).join('')}</div></section>
         <section id="d-marks" hidden></section>
         ${outline.length ? `<section><ul class="rows">${outline.map((o, i) => `<li><button type="button" class="d${Math.min(3, o.depth)}${i === here ? ' here' : ''}" data-page="${o.page || ''}"><span>${esc(o.title)}</span><span class="n">${o.page ? esc(nums.name(o.page)) : ''}</span></button></li>`).join('')}</ul></section>` : ''}
       </div>
       <div data-pane="book">
         <section><div class="card"><input id="f-title" value="${esc(meta.title)}" aria-label="${t('details.title')}" autocomplete="off" enterkeyhint="done"><input id="f-author" value="${esc(meta.author)}" placeholder="${t('details.author')}" aria-label="${t('details.author')}" autocomplete="off" enterkeyhint="done"></div></section>
         <section><div class="card">
           <select id="f-shelf" aria-label="${t('details.shelf')}"><option value="">${t('shelf.onNoShelf')}</option>${app.shelves.map((x) => `<option value="${esc(x.id)}"${meta.shelf === x.id ? ' selected' : ''}>${esc(x.name)}</option>`).join('')}<option value="__new">${t('details.newShelfEllipsis')}</option></select>
           <input id="f-new-shelf" placeholder="${t('details.itsName')}" aria-label="${t('details.nameOfTheNewShelf')}" autocomplete="off" enterkeyhint="done" hidden>
           <input id="f-section" value="${esc(meta.section || '')}" placeholder="${t('details.section')}" aria-label="${t('details.section')}" autocomplete="off" enterkeyhint="done" list="f-sections"${meta.shelf ? '' : ' hidden'}>
           <datalist id="f-sections">${sectionsOf(app.metas, meta.shelf).map((x) => `<option value="${esc(x)}">`).join('')}</datalist></div></section>
         <section><div class="cloths" role="radiogroup" aria-label="${t('details.colour')}">${this.clothTiles(look)}</div></section>
         <section><div class="kinds" role="radiogroup" aria-label="${t('details.boundIn')}">${this.kinds(bindingKind(look), look.cloth)}<div class="confirm" data-ask="material-all"><button type="button" class="btn" data-act="material-all">${t('details.allBooks')}</button><button type="button" class="btn" data-act="material-all-yes" aria-label="${t('details.bindAllBooks')}" title="${t('details.bindAllBooks')}" hidden>${ICON.check}</button><button type="button" class="btn" data-act="material-all-no" aria-label="${t('details.leaveThem')}" hidden>${ICON.close}</button></div></div></section>
         <section><div class="covers" id="d-covers"></div></section>
         ${meta.text ? '' : `<section><div class="line"><span>${t('details.rightToLeft')}</span><button type="button" class="switch" id="d-rtl" role="switch" aria-checked="${!!meta.turned}" aria-label="${t('details.rightToLeftHint')}"></button></div></section>`}
         ${meta.text ? `<section><button type="button" class="more" data-act="type">${ICON.type}<span>${t('details.type')}</span>${ICON.right}</button></section>` : ''}
         <section><h3>${t('details.paper')}</h3><div id="pe-book"></div><button type="button" class="btn" data-act="paper-lib"${meta.paper ? '' : ' hidden'}>${t('details.likeTheOthers')}</button></section>
         <section><p class="quiet">${esc(meta.fileName || '')}<br>${t('details.pagesCount', { size: bytes(meta.size), pages: meta.turned || meta.pages })}</p>
           <div class="confirm" style="margin-top:12px"><button type="button" class="btn" data-act="export" aria-label="${t('details.exportPdf')}" title="${t('details.exportPdf')}" style="flex:1">${ICON.share}</button><div style="flex:1">${binRow('remove', t('details.removeBook'), t('details.removeWithMarks'))}</div></div></section>
       </div>`,
    );
    $('panel-name').textContent = meta.title;
    const q = (sel) => body.querySelector(sel);
    const still = () => this.panelMode === 'details' && body.contains(cover);
    const cover = q('#d-cover');
    const showCover = async () => {
      const c = await coverPic(app, meta, meta.look, 116);
      if (still()) cover.replaceChildren(c);
    };
    showCover();
    let made = false;
    this.tabs(body, reading ? 'book' : this.detailsTab || 'reading', (t) => {
      if (!reading) this.detailsTab = t;
      if (t === 'book' && !made) {
        made = true;
        this.bookLooks(meta, body, showCover);
      }
    });

    if (!reading)
      q('[data-act="open"]').addEventListener('click', () => {
        this.closePanel();
        app.openBookById(meta.id);
      });
    body.addEventListener('click', this.goPage ??= (e) => {
      const b = e.target.closest('[data-page]');
      const p = b && parseInt(b.dataset.page, 10);
      if (!p) return;
      this.closePanel();
      app.openBookById(this.detailsOf, p);
    });
    this.detailsOf = meta.id;

    const saveText = () => {
      const t = q('#f-title').value.trim();
      const a = q('#f-author').value.trim();
      if (!((t && t !== meta.title) || a !== (meta.author || ''))) return;
      if (t) meta.title = t;
      meta.author = a;
      app.updateMeta(meta, { retexture: true });
      q('h1').textContent = meta.title;
      showCover();
      this.syncName();
    };
    for (const id of ['#f-title', '#f-author']) {
      q(id).addEventListener('change', saveText);
      typing(q(id));
    }
    const sel = q('#f-shelf');
    const sec = q('#f-section');
    sel.addEventListener('change', async () => {
      const fresh = sel.value === '__new';
      q('#f-new-shelf').hidden = !fresh;
      if (fresh) return q('#f-new-shelf').focus();
      await app.setBookShelf(meta, sel.value || null);
      sec.hidden = !meta.shelf;
      sec.value = '';
      q('#f-sections').innerHTML = sectionsOf(app.metas, meta.shelf).map((x) => `<option value="${esc(x)}">`).join('');
    });
    typing(q('#f-new-shelf'), async () => {
      const v = q('#f-new-shelf').value.trim();
      if (!v) return;
      await app.setBookShelf(meta, app.createShelf(v).id);
      this.openDetails(meta);
    });
    typing(sec);
    sec.addEventListener('change', () => app.setBookSection(meta, sec.value));
    if (meta.text) q('[data-act="type"]').addEventListener('click', () => this.openType(meta));
    q('[data-act="export"]').addEventListener('click', () => app.exportBook(meta));
    const rtl = q('#d-rtl');
    if (rtl) rtl.addEventListener('click', async () => {
      if (rtl.disabled) return;
      rtl.disabled = true;
      rtl.setAttribute('aria-checked', String(rtl.getAttribute('aria-checked') !== 'true'));
      await app.turnBook(meta.id);
      rtl.disabled = false;
    });
    ask(body, 'remove', () => {
      this.closePanel();
      app.removeBook(meta);
    });

    // the pages you wrote on
    if (reading) return;
    const marks = await store.getMarks(meta.id);
    if (!still()) return;
    const on = [...marks.keys()].filter((p) => marks.get(p).length).sort((a, b) => a - b);
    const box = q('#d-marks');
    box.hidden = !on.length;
    box.innerHTML = `<div class="chips"><span style="align-self:center;color:var(--text2)">${ICON.mark}</span>${on.slice(0, 300).map((p) => `<button type="button" data-page="${p}" aria-label="${t('details.yourMarksOnPage', { page: nums.name(p) })}">${esc(nums.name(p))}</button>`).join('')}</div>`;
  }

  /** The colours a binding comes in; one of its own stands first. */
  clothTiles(look) {
    const cloths = [...new Set([look.first, look.cloth])].filter((c) => c && !CLOTHS.includes(c)).concat(CLOTHS);
    return cloths.map((c) => `<button type="button" role="radio" class="pic cloth" data-cloth="${c}" data-kind="${bindingKind(look)}" style="--c:${c}" aria-checked="${c === look.cloth}" aria-label="${t(CLOTH_NAMES[c]) || t('details.itsOwnColour')}" title="${t(CLOTH_NAMES[c]) || t('details.itsOwnColour')}"></button>`).join('');
  }
  cloths(box, look) {
    box.innerHTML = this.clothTiles(look);
  }

  /** How it is bound and what it is printed on. */
  bookLooks(meta, body, showCover) {
    const app = this.app;
    const q = (sel) => body.querySelector(sel);
    const box = q('#d-covers');
    let turn = 0;
    // its covers (the PDF's first page, a stamped one, a picture of yours), and its spine in the three ways there are
    const covers = async () => {
      const t = ++turn;
      const { look } = meta;
      const pics = [];
      for (const [mode, name] of [['image', meta.text ? t('details.itsOwnCover') : t('details.pdfsFirstPage')], ['cloth', t('details.stamped')]]) pics.push([`data-cover="${mode}"`, name, look.coverMode === mode, await coverPic(app, meta, { ...look, coverMode: mode }, 104)]);
      const own = await store.getOwnCover(meta.id).catch(() => null);
      const place = document.createElement('span');
      if (own) place.append(await coverPic(app, meta, { ...look, coverMode: 'own' }, 104));
      else place.style.width = pics[1][3].style.width;
      place.insertAdjacentHTML('beforeend', ICON.picture);
      pics.push([`data-cover="own" class="own${own ? '' : ' empty'}"`, t('details.aPictureOfYourOwn'), look.coverMode === 'own', place]);
      for (const s of SPINES) pics.push([`data-spine="${s.key}"`, t(s.label), look.spineStyle === s.key, await spinePic(app, meta, { ...look, spineStyle: s.key }, 104)]);
      if (t !== turn || this.panelMode !== 'details' || !document.contains(box)) return;
      box.replaceChildren(
        ...pics.flatMap(([attr, name, on, pic], i) => {
          const b = document.createElement('div');
          b.innerHTML = `<button type="button" ${attr} aria-pressed="${on}"></button>`;
          const k = b.firstChild;
          nameIt(k, name);
          k.appendChild(pic);
          if (i !== 3) return [k];
          const gap = document.createElement('span');
          gap.className = 'gap';
          return [gap, k];
        }),
      );
    };
    covers();
    const change = (patch) => {
      app.setLook(meta, patch);
      covers();
      showCover();
    };
    box.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      // (yours, for the first time or once more: which picture?)
      if (b && b.dataset.cover === 'own' && (b.classList.contains('empty') || b.getAttribute('aria-pressed') === 'true')) return $('cover-input').click();
      if (b) change(b.dataset.cover ? { coverMode: b.dataset.cover } : { spineStyle: b.dataset.spine });
    });
    $('cover-input').onchange = async (e) => {
      const file = e.target.files[0];
      e.target.value = '';
      if (!file) return;
      try {
        await app.setOwnCover(meta, file);
      } catch {
        this.toast(`Can’t read ${file.name}`, 3000);
        return;
      }
      if (this.panelMode !== 'details' || !document.contains(box)) return;
      covers();
      showCover();
      this.cloths(q('.cloths'), meta.look);
      q('.kinds').querySelectorAll('.pic').forEach((x) => x.style.setProperty('--c', meta.look.cloth));
    };
    q('.cloths').addEventListener('click', (e) => {
      const b = e.target.closest('[data-cloth]');
      if (!b) return;
      change({ cloth: b.dataset.cloth });
      choose(q('.cloths'), 'cloth', b.dataset.cloth);
      q('.kinds').querySelectorAll('.pic').forEach((x) => x.style.setProperty('--c', b.dataset.cloth));
    });
    q('.kinds').addEventListener('click', (e) => {
      const b = e.target.closest('[data-material]');
      if (!b) return;
      change({ material: b.dataset.material });
      choose(q('.kinds'), 'material', b.dataset.material);
      q('.cloths').querySelectorAll('.pic').forEach((x) => (x.dataset.kind = b.dataset.material));
    });
    ask(body, 'material-all', (open) => {
      open(false);
      app.setMaterialAll(bindingKind(meta.look));
    });

    // its paper: the library's, until changed here
    const back = q('[data-act="paper-lib"]');
    const own = (st, final) => {
      app.setBookPaper(meta, st, { final });
      back.hidden = false;
    };
    const base = () => (meta.text && meta.text.sheet) || app.libraryPaper;
    const sheet = meta.text && meta.text.sheet && meta.text.sheet.type;
    this.mountPaperEditor(q('#pe-book'), meta.paper || base(), own, sheet);
    back.addEventListener('click', () => {
      app.setBookPaper(meta, null);
      this.mountPaperEditor(q('#pe-book'), base(), own, sheet);
      back.hidden = true;
    });
  }

  onOutline() {
    if (this.panelMode === 'details') this.openDetails(this.app.currentMeta());
  }

  /** Re-open the panel that is on screen, so a locale switch never leaves it half-translated. */
  panelRebuild() {
    const m = this.panelMode;
    if (!m || this.panel.hidden) return;
    const tab = this.panel.querySelector('[data-tab][aria-selected="true"]');
    const t = tab ? tab.dataset.tab : undefined;
    if (m === 'index') this.openIndex();
    else if (m === 'bin') this.openBin();
    else if (m === 'book') this.openBook(t);
    else if (m === 'details') this.openDetails(this.detailsMeta || this.app.currentMeta());
    else if (m === 'shelf') this.openShelfPanel(this.shelfRow);
    else if (m === 'type') this.openType(this.detailsMeta);
    else if (m === 'settings') this.openSettings(t || 'app');
    else if (m === 'catalogue') this.openCatalogue();
  }

  onOpened() {
    this.pokeChrome();
  }
}

// ------------------------------------------------------------------ how it is done: each with a small drawing
const draw = (d) => `<svg viewBox="0 0 74 52" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path opacity=".45" d="M37 46c-6-4-17-5-30-3V11c13-2 24-1 30 3 6-4 17-5 30-3v32c-13-2-24-1-30 3zM37 14v32"/>${d}</svg>`;
const tip = (x, y) => `<circle cx="${x}" cy="${y}" r="5" fill="currentColor" stroke="none"/>`;
const HOW = `<section><div class="how">
  ${draw(`${tip(61, 29)}<path d="M53 29H33M38 24l-5 5 5 5"/>`)}<span>${t('help.swipe')}</span>
  ${draw(`${tip(37, 27)}<circle cx="37" cy="27" r="9.5"/>`)}<span>${t('help.tapMiddle')}</span>
  ${draw(`${tip(28, 34)}${tip(46, 20)}<path d="M23 38l-5 4M51 16l5-4"/>`)}<span>${t('help.pinch')}</span>
  ${draw(`<path d="M16 24h12M54 24h12"/><path d="M30 16h22v16H30z" fill="currentColor" fill-opacity=".3" stroke="none"/><path d="M34 24h14"/>${tip(43, 31)}`)}<span>${t('help.holdWord')}</span>
  ${draw(`<path d="M37 14C42 5 50 2 58 4c-7 7-12 17-21 42"/>${tip(54, 12)}`)}<span>${t('help.touchToStop')}</span>
  ${draw('<path d="M50 12V3h6v8" fill="var(--flag)" stroke="none"/><path d="M50 12V3h6v8" stroke="var(--flag)"/>')}<span>${t('help.tapFlag')}</span>
  ${draw('<path d="M17 34c4-6 7-6 9-2s5 1 7-1"/><path d="M33 31l3-6L52 9l4 4-16 16z"/>')}<span>${t('help.holdTool')}</span>
  ${draw(`<path d="M22 14v22M19 14h6M19 36h6"/><path d="M31 31c3-6 6-6 7-2s4 2 6-2 5-3 6 1 4 1 7-2"/>`)}<span>${t('help.penTapType')}</span>
  ${draw(`<path d="M30 16h9v26h-9z" fill="var(--panel)"/>${tip(34.5, 29)}<path d="M21 29h-7M17 25l-4 4 4 4M48 29h8M53 25l4 4-4 4"/>`)}<span>${t('help.holdBookMove')}</span>
</div></section>
<section class="keys">${[
  ['← →', t('help.keys.pageOrBook')],
  ['Enter', t('help.keys.open')],
  ['Esc', t('help.keys.close')],
  ['H P G E', t('help.keys.highlightPenPencilEraser')],
  ['⌘ F', t('help.keys.search')],
  ['⌘ Z', t('help.keys.undoRedo')],
  ['B', t('help.keys.bookmark')],
  ['R', t('help.keys.backToWhere')],
  ['+ − 0', t('help.keys.zoom')],
  ['M', t('help.keys.readingGlass')],
  ['L', t('help.keys.lightAndRoom')],
]
  .map(([k, w]) => `<kbd>${k}</kbd><span>${w}</span>`)
  .join('')}</section>`;
