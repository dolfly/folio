import { createApp } from 'vue';
import { createPinia } from 'pinia';
import App from './App.vue';
import router from './router';
import './styles/app.css';

const app = createApp(App);

app.use(createPinia());
app.use(router);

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
