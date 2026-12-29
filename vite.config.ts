import { fileURLToPath, URL } from 'node:url';
import { defineConfig } from 'vitest/config';
import vue from '@vitejs/plugin-vue';

// Folio's 3D engine (src/engine) is a faithful, module-by-module migration of the
// original vanilla ES modules. It imports `three` as a bare specifier, which the old
// build resolved through an import map. Here it is aliased to the vendored module so the
// exact upstream build is kept rather than a registry version.
export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: {
      three: fileURLToPath(new URL('./src/vendor/three/three.module.min.js', import.meta.url)),
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  server: {
    proxy: {
      // In plain-browser development the SPA calls its own origin's /api; hand
      // that to the local Folio server. Inside the MyGo shell the page uses the
      // folio://api/ scheme instead and never reaches this proxy.
      '/api': 'http://127.0.0.1:8080',
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: true,
    // three.js and PDF.js are large; the warning threshold is raised so the build log stays useful.
    chunkSizeWarningLimit: 1600,
    rollupOptions: {
      output: {
        manualChunks: {
          three: ['three'],
          vue: ['vue', 'vue-router', 'pinia'],
        },
      },
    },
  },
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
  },
});
