<script setup lang="ts">
import { onBeforeUnmount, onMounted, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useAppStore } from '@/stores/app';
import { boot } from '@/engine/main.js';
import type { FolioApp } from '@/engine/main.js';
import type { AppMode } from '@/stores/app';
import AccountButton from '@/components/AccountButton.vue';
import BooksPanel from '@/components/BooksPanel.vue';
import ReadAloud from '@/components/ReadAloud.vue';

const route = useRoute();
const router = useRouter();
const store = useAppStore();

let app: FolioApp | null = null;
let observer: MutationObserver | null = null;

/**
 * Where the engine is right now. The engine writes `data-mode` as `'reading' | 'shelf'`
 * (src/engine/ui.js:setReading); the store and the URL speak the SPA's own `'reader' | 'shelf'`.
 */
function engineMode(): AppMode {
  return document.body.dataset.mode === 'reading' ? 'reader' : 'shelf';
}

type Target = { name: 'reader'; id: string } | { name: 'shelf' };

/** A URL→engine transition still in flight; while set, engine→URL sync stays quiet. */
let pendingTarget: Target | null = null;

/** Has the engine (its data-mode + open book) reached the URL's target? */
function engineAt(target: Target): boolean {
  const mode = document.body.dataset.mode;
  if (target.name === 'shelf') return mode !== 'reading';
  return mode === 'reading' && app?.reader?.meta?.id === target.id;
}

/** Mirror the engine's mode/theme/current book into the Pinia store. */
function syncStoreFromEngine() {
  const mode = engineMode();
  store.setMode(mode);
  store.setTheme(document.body.dataset.theme || 'light');
  const meta = mode === 'reader' ? app?.reader?.meta : null;
  store.setCurrentBook(meta?.id ?? null, meta?.title ?? null);
}

/** Keep the address bar in step with a mode the engine changed on its own. */
function syncUrlFromEngine() {
  if (pendingTarget) return; // a URL→engine transition is still settling
  const mode = engineMode();
  if (mode === 'reader') {
    const id = app?.reader?.meta?.id;
    if (id && route.name !== 'reader') {
      router.replace({ name: 'reader', params: { id } }).catch(() => {});
    }
  } else if (route.name !== 'shelf') {
    router.replace({ name: 'shelf' }).catch(() => {});
  }
}

function reflectEngineState() {
  syncStoreFromEngine();
  if (pendingTarget && engineAt(pendingTarget)) pendingTarget = null;
  syncUrlFromEngine();
}

/** Drive the engine from the URL: back/forward, manual hash edits, cold-start deep links. */
function applyUrlToEngine(name: unknown, id: unknown) {
  if (!app) return;
  const target: Target = name === 'reader' && typeof id === 'string' && id
    ? { name: 'reader', id }
    : { name: 'shelf' };
  if (engineAt(target)) {
    pendingTarget = null;
    return;
  }
  pendingTarget = target;
  if (target.name === 'reader') app.openBookById(target.id);
  else if (app.reader.isOpen) app.reader.close();
}

onMounted(async () => {
  // Build the WebGL scene and wire the DOM. This is the only imperative entry point;
  // Vue owns the markup below, the engine owns the scene and its DOM behaviour.
  app = await boot();

  syncStoreFromEngine();
  observer = new MutationObserver(reflectEngineState);
  observer.observe(document.body, {
    attributes: true,
    attributeFilter: ['data-mode', 'data-theme'],
  });

  // Cold-start deep links, back/forward, and manual hash edits all land here.
  watch(
    () => [route.name, route.params.id] as const,
    ([name, id]) => applyUrlToEngine(name, id),
    { immediate: true },
  );
});

onBeforeUnmount(() => {
  observer?.disconnect();
  observer = null;
});
</script>

<template>
  <canvas id="stage" aria-label="Bookshelf"></canvas>

  <header id="bar">
    <div class="cap">
      <button type="button" class="ib r" id="rb-close" data-i="left" data-n="Back to the shelf"></button>
      <button type="button" class="ib" id="now-btn" data-i="index" data-n="All books"></button>
      <button type="button" class="ib" id="find-btn" data-i="loupe" data-n="Search"></button>
      <button type="button" class="ib s" id="sort-btn" data-i="arrange" data-n="Arrange the shelf" aria-haspopup="true" aria-expanded="false"></button>
    </div>
    <button type="button" id="bar-name" hidden></button>
    <div class="cap">
      <button type="button" class="ib" id="type-btn" data-i="type" data-n="Type" aria-pressed="false" hidden></button>
      <button type="button" class="ib" id="details-btn" data-i="info" data-n="About this book"></button>
      <button type="button" class="ib" id="light-btn" data-n="Light and room" aria-haspopup="true" aria-expanded="false"><span data-i="lamp"></span><span id="light-time"></span></button>
      <button type="button" class="ib s" id="add-btn" data-i="plus" data-n="Add books" aria-haspopup="true" aria-expanded="false"></button>
      <BooksPanel />
      <AccountButton />
      <button type="button" class="ib" id="settings-btn" data-i="settings" data-n="Settings"></button>
    </div>
  </header>

  <ReadAloud />

  <div id="finder" role="group" aria-label="What was found" hidden>
    <button type="button" class="ib" id="find-prev" data-i="left" data-n="The one before"></button>
    <button type="button" id="find-what"></button>
    <button type="button" class="ib" id="find-next" data-i="right" data-n="The next one"></button>
    <button type="button" class="ib" id="find-end" data-i="close" data-n="End the search"></button>
  </div>

  <section id="empty" hidden>
    <button type="button" id="empty-add" data-i="plus" data-n="Add books"></button>
    <button type="button" class="btn" id="empty-folder">Add a folder</button>
    <button type="button" class="btn" id="empty-catalogue">Catalogue</button>
  </section>

  <nav id="tray" aria-label="Pages and tools" hidden>
    <button type="button" class="ib" id="rb-back" hidden></button>
    <div class="tray-pages">
      <button type="button" class="ib" id="rb-prev" data-i="left" data-n="Previous page"></button>
      <button type="button" id="rb-pages" aria-label="Go to a page"><span id="rb-left">1</span><i aria-hidden="true">–</i><span id="rb-right">2</span></button>
      <button type="button" class="ib" id="rb-next" data-i="right" data-n="Next page"></button>
      <button type="button" class="ib" id="rb-bookmark" data-i="flag" data-n="Bookmark" aria-pressed="false"></button>
    </div>
    <button type="button" class="ib" id="rb-hand" data-i="hand" data-n="No tool" aria-pressed="true"></button>
    <div class="tray-tools" role="group" aria-label="Tools">
      <button type="button" id="rb-pen" data-tool="pen" aria-pressed="false"></button>
      <button type="button" id="rb-pencil" data-tool="pencil" aria-pressed="false"></button>
      <button type="button" id="rb-yellow" data-tool="yellow" aria-pressed="false"></button>
      <button type="button" id="rb-pink" data-tool="pink" aria-pressed="false"></button>
      <button type="button" id="rb-eraser" data-tool="eraser" aria-pressed="false"></button>
    </div>
    <div class="tray-more">
      <button type="button" class="ib" id="rb-undo" data-i="undo" data-n="Undo" disabled></button>
      <button type="button" class="ib" id="rb-redo" data-i="redo" data-n="Redo" disabled></button>
      <button type="button" class="ib" id="rb-mag" data-i="glass" data-n="Reading glass" aria-pressed="false"></button>
    </div>
  </nav>
  <button type="button" id="tray-mini" aria-label="Tools"></button>

  <div class="pop menu" id="add-menu" role="menu" hidden tabindex="-1">
    <button type="button" role="menuitem" id="add-catalogue"><span data-i="globe"></span>Catalogue</button>
    <button type="button" role="menuitem" id="add-files"><span data-i="file"></span>Files</button>
    <button type="button" role="menuitem" id="add-folder-btn"><span data-i="folder"></span>A folder, as a shelf</button>
  </div>

  <div class="pop" id="arrange-pop" aria-label="Arrange the shelf" hidden tabindex="-1">
    <div class="cols">
      <div class="menu" id="ap-group" role="radiogroup" aria-label="Group"><h3>Group</h3></div>
      <div class="menu" id="ap-order" role="radiogroup" aria-label="Order"><h3>Order</h3></div>
    </div>
    <div id="ap-shelves" hidden></div>
  </div>

  <div class="pop" id="light-pop" aria-label="Light and room" hidden tabindex="-1">
    <div class="lights" id="lp-lights" role="group" aria-label="Lights"></div>
    <div id="lp-more"></div>
    <div class="line" id="lp-page"><div id="lp-day"></div><button type="button" class="ib toggle" id="lp-dark" data-i="moon" data-n="Dark pages" aria-pressed="false"></button></div>
    <div class="room">
      <div class="swatches" id="lp-wall" role="radiogroup" aria-label="Wall"></div>
      <div class="swatches s" id="lp-board" role="radiogroup" aria-label="Board"></div>
    </div>
  </div>

  <div class="pop" id="goto" aria-label="Go to a page" hidden tabindex="-1">
    <div class="goto-track"><input type="range" id="goto-range" min="1" max="2" value="1" aria-label="Page"><div id="goto-flags" aria-hidden="true"></div></div>
    <div class="goto-num"><input type="text" id="goto-num" inputmode="numeric" enterkeyhint="go" autocomplete="off" aria-label="Page"><span id="goto-of"></span></div>
    <label class="goto-own"><span>Printed on this page</span><input type="text" id="goto-own" inputmode="numeric" enterkeyhint="done" autocomplete="off"></label>
  </div>

  <div class="pop" id="picked" role="group" aria-label="These words" hidden tabindex="-1">
    <button type="button" class="ib" data-act="copy" data-i="copy" data-n="Copy"></button>
    <button type="button" class="ib" data-mark="yellow"><i class="dot"></i></button>
    <button type="button" class="ib" data-mark="pink"><i class="dot"></i></button>
    <button type="button" class="ib" data-dye="next" data-n="Another colour" hidden><i class="dot"></i></button>
    <button type="button" class="ib" data-dye="none" data-i="trash" data-n="Remove the highlight" hidden></button>
    <button type="button" class="ib" data-act="find" data-i="loupe" data-n="Find in this book"></button>
  </div>

  <textarea id="note-in" aria-label="A note on the page" rows="1" autocapitalize="sentences" spellcheck="false" hidden></textarea>
  <i id="caret" aria-hidden="true" hidden></i>

  <div class="pop" id="ink-pop" aria-label="Tool" hidden tabindex="-1"></div>

  <aside id="panel" hidden tabindex="-1">
    <div class="panel-head"><h2 id="panel-name"></h2><div id="panel-tools"></div><button type="button" class="ib" id="panel-close" data-i="close" data-n="Close"></button></div>
    <div class="panel-body" id="panel-body"></div>
  </aside>

  <button type="button" id="flag-tip" hidden></button>
  <div id="toast" role="status" aria-live="polite"><span></span><i></i></div>
  <div id="drop" hidden><span data-i="plus"></span></div>
  <input type="file" id="file-input" accept="application/pdf,.pdf,application/epub+zip,.epub,text/plain,.txt,.md,text/xml,.xml,.json,.gz" multiple hidden>
  <input type="file" id="folder-input" webkitdirectory multiple hidden>
  <input type="file" id="cover-input" accept="image/*" hidden>
  <input type="file" id="backup-input" accept=".zip,application/zip" hidden>
</template>
