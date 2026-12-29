import { createRouter, createWebHashHistory } from 'vue-router';
import LibraryView from '@/views/LibraryView.vue';

/**
 * Folio is a single canvas-driven scene: the shelf and the reader share one WebGL stage
 * and cross-fade in place. Both routes therefore render the same component (so Vue never
 * remounts the engine), and the URL only records where you are — the shelf, or a specific
 * book — for deep links and the back button.
 */
const router = createRouter({
  history: createWebHashHistory(),
  routes: [
    { path: '/', name: 'shelf', component: LibraryView },
    { path: '/book/:id', name: 'reader', component: LibraryView },
    { path: '/:pathMatch(.*)*', redirect: '/' },
  ],
});

export default router;
