<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useAppStore } from '@/stores/app';
import { useAuthStore } from '@/stores/auth';
import { useBooksStore } from '@/stores/books';
import { useCloudSyncStore, canSync } from '@/stores/cloudSync';
import { useI18n } from '@/i18n';
import { boot } from '@/engine/main.js';
import { setIcon } from '@/engine/icons.js';
import type { FolioApp } from '@/engine/main.js';
import type { AppMode } from '@/stores/app';
import BooksPanel from '@/components/BooksPanel.vue';
import CloudSyncPanel from '@/components/CloudSyncPanel.vue';
import ReadAloud from '@/components/ReadAloud.vue';

const route = useRoute();
const router = useRouter();
const store = useAppStore();
const auth = useAuthStore();
const books = useBooksStore();
const cloud = useCloudSyncStore();
const { t } = useI18n();

const app = shallowRef<FolioApp | null>(null);
const readAloud = ref<{ toggle(): void } | null>(null);
const booksPanel = ref<{ open(): void } | null>(null);
const readActive = ref(false);
let observer: MutationObserver | null = null;

// The read-aloud toolbar button shows the "on" speaker only while a session is
// live; when off it shows the crossed-out speaker (DO-886 R2).
watch(readActive, (v) => {
  const b = document.getElementById('rb-read');
  if (b) setIcon(b, v ? 'read' : 'readOff');
});

function openCloudBooks() {
  app.value?.closePopovers();
  booksPanel.value?.open();
}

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
  return mode === 'reading' && app.value?.reader?.meta?.id === target.id;
}

/** Mirror the engine's mode/theme/current book into the Pinia store. */
function syncStoreFromEngine() {
  const mode = engineMode();
  store.setMode(mode);
  store.setTheme(document.body.dataset.theme || 'light');
  const meta = mode === 'reader' ? app.value?.reader?.meta : null;
  store.setCurrentBook(meta?.id ?? null, meta?.title ?? null);
}

/** Keep the address bar in step with a mode the engine changed on its own. */
function syncUrlFromEngine() {
  if (pendingTarget) return; // a URL→engine transition is still settling
  const mode = engineMode();
  if (mode === 'reader') {
    const id = app.value?.reader?.meta?.id;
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
  if (!app.value) return;
  const target: Target = name === 'reader' && typeof id === 'string' && id
    ? { name: 'reader', id }
    : { name: 'shelf' };
  if (engineAt(target)) {
    pendingTarget = null;
    return;
  }
  pendingTarget = target;
  if (target.name === 'reader') app.value.openBookById(target.id);
  else if (app.value.reader.isOpen) app.value.reader.close();
}

onMounted(async () => {
  // Build the WebGL scene and wire the DOM. This is the only imperative entry point;
  // Vue owns the markup below, the engine owns the scene and its DOM behaviour.
  app.value = await boot();

  // Auto-upload books added locally to the cloud bookshelf when signed in and
  // cloud sync is on (DO-886 R4): the cloud upload entry is folded into the
  // local add flow.
  app.value.onBookAdded = (meta, file) => {
    if (!canSync(cloud.enabled, auth.isLoggedIn)) return;
    void books.upload(file, meta.title || '', meta.author || '').catch(() => {});
  };

  // The engine owns the side panel; it reports mode changes so the Vue shell can
  // mount/unmount the cloud-sync section it renders as a placeholder (DO-887).
  app.value.onPanelModeChange = (mode) => store.setSettingsOpen(mode === 'settings');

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
  <canvas id="stage" :aria-label="t('common.bookshelf')"></canvas>

  <header id="bar">
    <div class="cap">
      <button type="button" class="ib r" id="rb-close" data-i="left" data-n="reader.backToShelf"></button>
      <button type="button" class="ib" id="now-btn" data-i="index" data-n="common.allBooks"></button>
      <button type="button" class="ib" id="find-btn" data-i="loupe" data-n="reader.searchYourBooks"></button>
      <button type="button" class="ib s" id="sort-btn" data-i="arrange" data-n="arrange.arrangeShelf" aria-haspopup="true" aria-expanded="false"></button>
    </div>
    <button type="button" id="bar-name" hidden></button>
    <div class="cap">
      <button type="button" class="ib" id="type-btn" data-i="type" data-n="type.type" aria-pressed="false" hidden></button>
      <button type="button" class="ib" id="details-btn" data-i="info" data-n="details.aboutThisBook"></button>
      <button type="button" class="ib" id="light-btn" data-n="room.lightAndRoom" aria-haspopup="true" aria-expanded="false"><span data-i="lamp"></span><span id="light-time"></span></button>
      <button type="button" class="ib s" id="add-btn" data-i="plus" data-n="shelf.addBooks" aria-haspopup="true" aria-expanded="false"></button>
      <BooksPanel ref="booksPanel" />
      <button type="button" class="ib" id="settings-btn" data-i="settings" data-n="settings.title"></button>
    </div>
  </header>

  <ReadAloud ref="readAloud" :app="app" @update:active="readActive = $event" />

  <div id="finder" role="group" :aria-label="t('book.whatWasFound')" hidden>
    <button type="button" class="ib" id="find-prev" data-i="left" data-n="book.oneBefore"></button>
    <button type="button" id="find-what"></button>
    <button type="button" class="ib" id="find-next" data-i="right" data-n="book.nextOne"></button>
    <button type="button" class="ib" id="find-end" data-i="close" data-n="book.endSearch"></button>
  </div>

  <section id="empty" hidden>
    <button type="button" id="empty-add" data-i="plus" data-n="shelf.addBooks"></button>
    <button type="button" class="btn" id="empty-folder">{{ t('shelf.addFolder') }}</button>
    <button type="button" class="btn" id="empty-catalogue">{{ t('catalogue.catalogue') }}</button>
  </section>

  <nav id="tray" :aria-label="t('reader.pagesAndTools')" hidden>
    <button type="button" class="ib" id="rb-back" hidden></button>
    <div class="tray-pages">
      <button type="button" class="ib" id="rb-prev" data-i="left" data-n="reader.previousPage"></button>
      <button type="button" id="rb-pages" :aria-label="t('reader.goToPage')"><span id="rb-left">1</span><i aria-hidden="true">–</i><span id="rb-right">2</span></button>
      <button type="button" class="ib" id="rb-next" data-i="right" data-n="reader.nextPage"></button>
      <button type="button" class="ib" id="rb-bookmark" data-i="flag" data-n="reader.bookmark" aria-pressed="false"></button>
      <button type="button" class="ib" id="rb-read" data-i="readOff" :aria-pressed="readActive" :title="readActive ? t('readAloud.stopReading') : t('readAloud.startReading')" :aria-label="readActive ? t('readAloud.stopReading') : t('readAloud.startReading')" @click="readAloud?.toggle()"></button>
    </div>
    <button type="button" class="ib" id="rb-hand" data-i="hand" data-n="reader.noTool" aria-pressed="true"></button>
    <div class="tray-tools" role="group" :aria-label="t('reader.tools')">
      <button type="button" id="rb-pen" data-tool="pen" aria-pressed="false"></button>
      <button type="button" id="rb-pencil" data-tool="pencil" aria-pressed="false"></button>
      <button type="button" id="rb-yellow" data-tool="yellow" aria-pressed="false"></button>
      <button type="button" id="rb-pink" data-tool="pink" aria-pressed="false"></button>
      <button type="button" id="rb-eraser" data-tool="eraser" aria-pressed="false"></button>
    </div>
    <div class="tray-more">
      <button type="button" class="ib" id="rb-undo" data-i="undo" data-n="common.undo" disabled></button>
      <button type="button" class="ib" id="rb-redo" data-i="redo" data-n="common.redo" disabled></button>
      <button type="button" class="ib" id="rb-mag" data-i="glass" data-n="reader.readingGlass" aria-pressed="false"></button>
    </div>
  </nav>
  <button type="button" id="tray-mini" :aria-label="t('reader.tools')"></button>

  <div class="pop menu" id="add-menu" role="menu" hidden tabindex="-1">
    <button type="button" role="menuitem" id="add-catalogue"><span data-i="globe"></span>{{ t('catalogue.catalogue') }}</button>
    <button type="button" role="menuitem" id="add-files"><span data-i="file"></span>{{ t('shelf.files') }}</button>
    <button type="button" role="menuitem" id="add-folder-btn"><span data-i="folder"></span>{{ t('shelf.folderAsShelf') }}</button>
    <button v-if="cloud.enabled" type="button" role="menuitem" id="add-cloud-books" @click="openCloudBooks"><span data-i="globe"></span>{{ t('books.cloudBookshelf') }}</button>
  </div>

  <div class="pop" id="arrange-pop" :aria-label="t('arrange.arrangeShelf')" hidden tabindex="-1">
    <div class="cols">
      <div class="menu" id="ap-group" role="radiogroup" :aria-label="t('arrange.group')"><h3>{{ t('arrange.group') }}</h3></div>
      <div class="menu" id="ap-order" role="radiogroup" :aria-label="t('arrange.order')"><h3>{{ t('arrange.order') }}</h3></div>
    </div>
    <div id="ap-shelves" hidden></div>
  </div>

  <div class="pop" id="light-pop" :aria-label="t('room.lightAndRoom')" hidden tabindex="-1">
    <div class="lights" id="lp-lights" role="group" :aria-label="t('room.lights')"></div>
    <div id="lp-more"></div>
    <div class="line" id="lp-page"><div id="lp-day"></div><button type="button" class="ib toggle" id="lp-dark" data-i="moon" data-n="room.darkPages" aria-pressed="false"></button></div>
    <div class="room">
      <div class="swatches" id="lp-wall" role="radiogroup" :aria-label="t('room.wall')"></div>
      <div class="swatches s" id="lp-board" role="radiogroup" :aria-label="t('room.board')"></div>
    </div>
  </div>

  <div class="pop" id="goto" :aria-label="t('reader.goToPage')" hidden tabindex="-1">
    <div class="goto-track"><input type="range" id="goto-range" min="1" max="2" value="1" :aria-label="t('reader.page')"><div id="goto-flags" aria-hidden="true"></div></div>
    <div class="goto-num"><input type="text" id="goto-num" inputmode="numeric" enterkeyhint="go" autocomplete="off" :aria-label="t('reader.page')"><span id="goto-of"></span></div>
    <label class="goto-own"><span>{{ t('reader.printedOnThisPage') }}</span><input type="text" id="goto-own" inputmode="numeric" enterkeyhint="done" autocomplete="off"></label>
  </div>

  <div class="pop" id="picked" role="group" :aria-label="t('book.theseWords')" hidden tabindex="-1">
    <button type="button" class="ib" data-act="copy" data-i="copy" data-n="common.copy"></button>
    <button type="button" class="ib" data-mark="yellow"><i class="dot"></i></button>
    <button type="button" class="ib" data-mark="pink"><i class="dot"></i></button>
    <button type="button" class="ib" data-dye="next" data-n="book.anotherColour" hidden><i class="dot"></i></button>
    <button type="button" class="ib" data-dye="none" data-i="trash" data-n="book.removeHighlight" hidden></button>
    <button type="button" class="ib" data-act="find" data-i="loupe" data-n="book.findInThisBook"></button>
  </div>

  <textarea id="note-in" :aria-label="t('book.noteOnPage')" rows="1" autocapitalize="sentences" spellcheck="false" hidden></textarea>
  <i id="caret" aria-hidden="true" hidden></i>

  <div class="pop" id="ink-pop" :aria-label="t('ink.tool')" hidden tabindex="-1"></div>

  <aside id="panel" hidden tabindex="-1">
    <div class="panel-head"><h2 id="panel-name"></h2><div id="panel-tools"></div><button type="button" class="ib" id="panel-close" data-i="close" data-n="common.close"></button></div>
    <div class="panel-body" id="panel-body"></div>
  </aside>

  <button type="button" id="flag-tip" hidden></button>
  <div id="toast" role="status" aria-live="polite"><span></span><i></i></div>
  <div id="drop" hidden><span data-i="plus"></span></div>
  <input type="file" id="file-input" accept="application/pdf,.pdf,application/epub+zip,.epub,text/plain,.txt,.md,text/xml,.xml,.json,.gz" multiple hidden>
  <input type="file" id="folder-input" webkitdirectory multiple hidden>
  <input type="file" id="cover-input" accept="image/*" hidden>
  <input type="file" id="backup-input" accept=".zip,application/zip" hidden>

  <Teleport v-if="store.settingsOpen" :key="store.settingsMount" to="#cloud-sync-mount">
    <CloudSyncPanel />
  </Teleport>
</template>
