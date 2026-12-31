import { createApp } from 'vue';
import { createPinia } from 'pinia';
import App from './App.vue';
import router from './router';
import { useAuthStore } from './stores/auth';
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

// Restore a saved session, then bring settings in line with the server: a
// non-empty server wins (pull, and a reload applies it); an empty one receives
// the local settings (the first upload). Offline this fails quietly.
const auth = useAuthStore(pinia);
auth.restore();
void auth
  .syncNow()
  .then((result) => {
    if (result === 'pull' && typeof window !== 'undefined') window.location.reload();
  })
  .catch(() => {});

// Settings the engine writes are pushed to the server (debounced) while signed
// in, so the bookshelf stays in sync across the desktop and the web.
watchSettings(window.localStorage, () => {
  void auth.pushSettings().catch(() => {});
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
