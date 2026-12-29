// Build-time service worker version injection (DO-774).
//
// Browsers only install a new service worker when the served `/sw.js` bytes
// change. The source in public/sw.js carries a `__FOLIO_SW_VERSION__`
// placeholder; this script rewrites the built dist/sw.js to replace it with a
// per-build id (the git short sha, or CI's GITHUB_SHA), so every build ships a
// byte-different worker and old clients pick up the new bundle.
//
// Run as `node scripts/sw-version.mjs` after `vite build` (wired into
// `npm run build`). The pure helpers are also imported by the unit tests.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const VERSION_PLACEHOLDER = '__FOLIO_SW_VERSION__';
export const VERSION_LINE = `const VERSION = '${VERSION_PLACEHOLDER}';`;

/** Replace the placeholder in a service worker source with a concrete version. */
export function injectVersion(source, version) {
  const out = source.replace(VERSION_LINE, `const VERSION = '${version}';`);
  if (out === source) {
    throw new Error(`VERSION placeholder "${VERSION_LINE}" not found in service worker source`);
  }
  return out;
}

/**
 * Derive the build version. Prefers CI's GITHUB_SHA, then the local git HEAD,
 * and finally a timestamp so a build outside a git checkout is still unique.
 */
export function buildVersion(root) {
  const envSha = process.env.GITHUB_SHA;
  if (envSha) return `folio-spa-${envSha.slice(0, 8)}`;
  try {
    const sha = execFileSync('git', ['rev-parse', '--short=8', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
    }).trim();
    if (sha) return `folio-spa-${sha}`;
  } catch {
    // Not a git checkout (e.g. a tarball build); fall through to the timestamp.
  }
  return `folio-spa-${Date.now().toString(36)}`;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const swPath = resolve(root, 'dist', 'sw.js');
  if (!existsSync(swPath)) {
    console.error('dist/sw.js not found; run `vite build` before `node scripts/sw-version.mjs`.');
    process.exit(1);
  }
  const source = readFileSync(swPath, 'utf8');
  const version = buildVersion(root);
  writeFileSync(swPath, injectVersion(source, version));
  console.log(`service worker version -> ${version}`);
}
