# Folio (SPA)

A 3D bookshelf and reader for your own PDF, EPUB and text files — rebuilt as a
**Vue 3 + Vite single-page application**.

This branch (`spa`) is a clean-slate rewrite of Folio's web front-end. The original
vanilla ES-module engine (the WebGL shelf, the reader, EPUB/TXT/PDF parsing) is migrated
verbatim into the Vite project; the Vue 3 shell, Pinia state and Vue Router URL structure
wrap it.

## Features

- 3D bookshelf with grouping, ordering, lighting and room themes
- Import PDF, EPUB, TXT/Markdown, and folders (as shelves)
- Reader with 3D page turning (three.js), highlighter, pen/pencil, notes and bookmarks
- Typesetting and font controls, backup (ZIP) import/export
- Offline PWA (service worker + IndexedDB; files never leave the device)

## Development

```sh
npm install
npm run dev          # start the dev server
npm run typecheck    # vue-tsc --noEmit
npm run lint         # eslint
npm test             # vitest (unit tests)
npm run build        # typecheck + production build → dist/
npm run preview      # serve the production build
```

## Layout

```
index.html           Vite entry (mounts the Vue app)
src/
  main.ts            Vue bootstrap (+ service-worker registration)
  App.vue            <RouterView>
  views/LibraryView.vue   the static DOM shell + the engine bridge
  router/            shelf (#/) and reader (#/book/:id) routes
  stores/            Pinia snapshot of mode / theme / current book
  styles/app.css     the app's stylesheet
  engine/            the migrated 3D engine (verbatim ES modules)
  vendor/            vendored three.js, PDF.js, pdf-lib (bundled)
public/              static assets: fonts, icons, textures, pdf.js worker/cmaps
docs/spa-architecture.md   design notes
```

See [docs/spa-architecture.md](docs/spa-architecture.md) for the architecture and migration notes.

Upstream (proclus381/folio) changes are ported, never merged — see
[docs/upstream-sync.md](docs/upstream-sync.md) and `scripts/upstream-diff.mjs`.

## License

GPL-3.0-only. See [LICENSE](LICENSE) and [COPYRIGHT](COPYRIGHT) for the third-party
notices (three.js, PDF.js, pdf-lib, fonts, and the type assets).
