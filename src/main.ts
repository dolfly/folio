import { createApp, watch } from 'vue';
import { createPinia } from 'pinia';
import App from './App.vue';
import router from './router';
import { apiBase } from './api/client';
import { createBookSyncClient } from './api/book-sync';
import { BookSyncEngine, CONTENT_ASSET_KINDS } from './sync/engine';
import { createIndexedDbSyncAdapter } from './sync/indexeddb-adapter';
import { onLibraryChange } from './engine/store.js';
import { useAuthStore } from './stores/auth';
import { canSync, useCloudSyncStore } from './stores/cloudSync';
import { watchSettings } from './api/sync-watch';
import { initI18n } from './i18n';
import './styles/app.css';

// Resolve the UI language (explicit choice, else the browser language) before
// anything renders, so both the Vue shell and the engine start in the right
// locale. `folio.language` is a synced setting and flows through the existing
// flat-settings pipeline without extra handling.
initI18n(window.localStorage);

const app = createApp(App);

const pinia = createPinia();
app.use(pinia);
app.use(router);

// Restore the saved session and the cloud-sync switch. The switch defaults to
// OFF, so a cold start makes no account or cloud request at all until the user
// turns it on in Settings (DO-887).
const auth = useAuthStore(pinia);
const cloud = useCloudSyncStore(pinia);
auth.restore();
cloud.restore();

// Bring settings in line with the server only when cloud sync is on AND a
// session exists: a non-empty server wins (pull, and a reload applies it); an
// empty one receives the local settings (the first upload). Offline this fails
// quietly.
if (canSync(cloud.enabled, auth.isLoggedIn)) {
  void auth
    .syncNow()
    .then((result) => {
      if (result === 'pull' && typeof window !== 'undefined') window.location.reload();
    })
    .catch(() => {});
}

// Settings the engine writes are pushed to the server (debounced) while cloud
// sync is on and the user is signed in. With the switch off, writes stay local.
watchSettings(window.localStorage, () => {
  if (!canSync(cloud.enabled, auth.isLoggedIn)) return;
  void auth.pushSettings().catch(() => {});
});

// Book cloud sync (DO-888). The engine diffs the local IndexedDB library
// against the server's manifests and pushes/pulls state and assets through a
// serial outbox. Requests only fire when the switch is on AND a session
// exists (the `canSync` gate), so a cold start with the switch off never
// touches the network. Covers join the default content asset kinds.
const bookEngine = new BookSyncEngine(createBookSyncClient(apiBase()), createIndexedDbSyncAdapter(), {
  assetKinds: [...CONTENT_ASSET_KINDS, 'cover', 'own_cover'],
});

const syncBooks = () => {
  if (!canSync(cloud.enabled, auth.isLoggedIn) || !auth.token) return;
  void bookEngine.syncNow(auth.token).catch(() => {});
};

// Cold start, then again whenever the switch flips on or a session is restored.
syncBooks();
watch(() => [cloud.enabled, auth.isLoggedIn] as const, () => syncBooks());

// In-session changes (a book added/edited, a page read, a mark drawn) also
// sync — debounced — without waiting for the next cold start (DO-886 B3). The
// adapter suppresses its own pull write-back, so this never re-triggers a
// pull/push loop.
let bookSyncTimer: ReturnType<typeof setTimeout> | undefined;
onLibraryChange(() => {
  if (bookSyncTimer) clearTimeout(bookSyncTimer);
  bookSyncTimer = setTimeout(() => {
    bookSyncTimer = undefined;
    syncBooks();
  }, 800);
});

app.mount('#app');

// Offline support. Service workers need a secure context (https:// or localhost); add ?dev to
// the URL while editing so a cached copy never shadows your changes.
if ('serviceWorker' in navigator && window.isSecureContext) {
  if (!new URLSearchParams(location.search).has('dev')) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  } else {
    navigator.serviceWorker
      .getRegistrations()
      .then((regs) => regs.forEach((r) => r.unregister()))
      .catch(() => {});
  }
}
