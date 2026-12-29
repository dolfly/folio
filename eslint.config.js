import pluginVue from 'eslint-plugin-vue';
import { defineConfigWithVueTs, vueTsConfigs } from '@vue/eslint-config-typescript';

export default defineConfigWithVueTs(
  {
    name: 'app/files-to-lint',
    files: ['**/*.{ts,mts,tsx,vue}'],
  },
  {
    name: 'app/files-to-ignore',
    ignores: [
      '**/dist/**',
      '**/coverage/**',
      '**/node_modules/**',
      // The 3D engine is a verbatim JavaScript migration (not type-checked or linted here),
      // and the vendored third-party libraries (three, PDF.js, pdf-lib) are upstream code.
      '**/src/engine/**',
      '**/src/vendor/**',
      '**/public/**',
      // The Electron desktop app is out of scope for the SPA card (DO-786); its CommonJS
      // entry points legitimately use require().
      '**/desktop/**',
    ],
  },
  pluginVue.configs['flat/essential'],
  vueTsConfigs.recommended,
  {
    name: 'app/rules',
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
    },
  },
);
