// Upstream sync diff analysis (DO-885).
//
// Folio's `spa` line is a Vue 3 + Vite rewrite of the upstream
// proclus381/folio web front-end: upstream's vanilla `js/` modules live in
// `src/engine/` (verbatim migration), `css/app.css` became
// `src/styles/app.css`, `sw.js`/`index.html` were folded into the Vite build,
// and the fork added its own `server/` (Go + TTS + S3), `src/tts/`,
// `src/components/*.vue`, `public/mili/` and release pipeline. Upstream `main`
// therefore can NEVER be merged into `spa`; changes are analysed, mapped and
// ported feature-by-feature through normal PRs (see docs/upstream-sync.md).
//
// This script is READ-ONLY: it ensures the `upstream` remote exists and is
// fetched, computes the commits/diff between a baseline and a target, maps
// every changed file to its fork-side location, classifies it against the
// mapping table, and renders a Markdown report (stdout, or a file under
// docs/sync-reports/ with --write). It never modifies tracked code, never
// stages or commits, and never merges anything.
//
// The pure helpers below are unit-tested in test/upstream-diff.test.ts.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** The first-sync baseline: the merge-base between fork `spa` and upstream `main`. */
export const DEFAULT_BASELINE = 'd973579d2fd72b6234d0f2ff2da7f64c4da2af53';

export const UPSTREAM_URL = 'https://github.com/proclus381/folio.git';
export const DEFAULT_TARGET = 'upstream/main';

/** GitHub REST API base + upstream repo coordinates for open-PR tracking. */
export const GITHUB_API = 'https://api.github.com';
export const UPSTREAM_OWNER = 'proclus381';
export const UPSTREAM_REPO = 'folio';

/** File classification labels (mirrored in docs/upstream-sync.md). */
export const CATEGORIES = {
  ENGINE_MODIFIED: '需移植-引擎层(修改)',
  ENGINE_NEW: '需移植-引擎层(新增)',
  REFACTOR_CONFLICT: '冲突-上游删除(本fork仍保留)',
  DATA_ASSET: '仅数据资产',
  DATA_ASSET_DELETE: '仅数据资产(上游删除)',
  STYLE: '需移植-样式',
  SW_PWA: '需移植-SW/PWA',
  ENTRY_HTML: '需移植-入口HTML',
  DESKTOP_ONLY: '桌面-only',
  IGNORE: '可忽略',
  UNMAPPED: '未映射-需人工确认',
};

/**
 * Fork-owned / fork-diverged paths that a sync must never silently touch.
 * Two kinds: (1) paths that only exist in this fork (`server/`, `src/tts/`,
 * `public/mili/`, ReadAloud.vue) and (2) build/config files the fork rewrote
 * (Go module, Vite, npm, release pipeline). If an upstream change touches any
 * of them it means upstream adopted a new architecture or the fork's own file
 * would be clobbered — a loud warning, never an automatic copy.
 */
export const HIGH_CONFLICT_PATHS = [
  'server/',
  'src/tts/',
  'src/components/ReadAloud.vue',
  'public/mili/',
  '.github/workflows/',
  'Dockerfile',
  'go.mod',
  'go.sum',
  'main.go',
  'proxy.go',
  'mygo.json',
  'package.json',
  'package-lock.json',
  'vite.config.ts',
  'tsconfig.json',
];

/**
 * Upstream paths the fork deliberately diverged from during the SPA rewrite
 * (see docs/spa-architecture.md §4 and the build integration). Their upstream
 * diffs cannot be copied verbatim; they must be applied by hand onto the
 * fork-side equivalent and reconciled with the fork's own changes.
 */
export const DIVERGED_PATHS = {
  'index.html': 'fork removed the import map + css <link> and switched asset URLs to absolute /-prefixed Vite paths',
  'sw.js': 'fork rewrote it around a per-build VERSION placeholder (scripts/sw-version.mjs)',
  'css/app.css': 'fork moved it to src/styles/app.css and made url() paths absolute',
  'js/main.js': 'fork extracted module-level App construction into exported boot() and moved SW registration to src/main.ts',
  'js/pdfdoc.js': 'fork replaced new URL(../vendor/pdfjs/) with import.meta.env.BASE_URL',
  'js/ui-pictures.js': 'fork replaced dynamic new URL(../assets/) templates with BASE_URL',
  'js/catalogue-worker.js': 'fork replaced dynamic new URL(../assets/) templates with BASE_URL (upstream deleted this file)',
  'js/type/worker.js': 'fork replaced assets/type/ data paths with BASE_URL',
};

/** Ordered mapping rules: first match wins. `to` returns the fork-side path. */
export const MAPPING_RULES = [
  { match: /^js\/dict\//, to: (p) => p.replace(/^js\//, 'src/engine/') },
  { match: /^js\/find\//, to: (p) => p.replace(/^js\//, 'src/engine/') },
  { match: /^js\/type\//, to: (p) => p.replace(/^js\//, 'src/engine/') },
  { match: /^js\//, to: (p) => p.replace(/^js\//, 'src/engine/') },
  { match: /^css\//, to: (p) => p.replace(/^css\//, 'src/styles/') },
  { match: /^assets\//, to: (p) => p.replace(/^assets\//, 'public/assets/') },
  { match: /^icons\//, to: (p) => p.replace(/^icons\//, 'public/icons/') },
  { match: /^fonts\//, to: (p) => p.replace(/^fonts\//, 'public/fonts/') },
  { match: /^vendor\//, to: (p) => p.replace(/^vendor\//, 'src/vendor/') },
  { match: /^sw\.js$/, to: () => 'public/sw.js' },
  { match: /^index\.html$/, to: () => 'index.html' },
  { match: /^manifest/, to: (p) => `public/${p}` },
  { match: /^desktop\//, to: (p) => p },
];

/** Map an upstream repo path to its fork-side location ("" when unmapped). */
export function mapUpstreamPath(upstreamPath) {
  for (const { match, to } of MAPPING_RULES) {
    if (match.test(upstreamPath)) return to(upstreamPath);
  }
  return '';
}

/** Classify one change (status is A/M/D from `git diff --name-status`). */
export function classify(upstreamPath, status, exists = () => false) {
  const mapped = mapUpstreamPath(upstreamPath);
  if (upstreamPath.startsWith('desktop/')) return CATEGORIES.DESKTOP_ONLY;
  if (upstreamPath.startsWith('assets/')) {
    return status === 'D' ? CATEGORIES.DATA_ASSET_DELETE : CATEGORIES.DATA_ASSET;
  }
  if (upstreamPath.startsWith('css/')) return CATEGORIES.STYLE;
  if (upstreamPath === 'sw.js') return CATEGORIES.SW_PWA;
  if (upstreamPath === 'index.html') return CATEGORIES.ENTRY_HTML;
  if (upstreamPath.startsWith('js/')) {
    if (status === 'D') return exists(mapped) ? CATEGORIES.REFACTOR_CONFLICT : CATEGORIES.IGNORE;
    if (status === 'A') return CATEGORIES.ENGINE_NEW;
    return CATEGORIES.ENGINE_MODIFIED;
  }
  return CATEGORIES.UNMAPPED;
}

/** Classify a list of `{ path, status }` changes; `exists` tests fork-side presence. */
export function classifyAll(changes, exists = () => false) {
  return changes.map(({ path, status }) => ({
    path,
    status,
    mapped: mapUpstreamPath(path),
    category: classify(path, status, exists),
    diverged: DIVERGED_PATHS[path] || null,
  }));
}

/**
 * Warn when a changed upstream path touches a fork-owned / fork-diverged path.
 * Returns `{ upstreamPath, mapped, prefix }` for every collision. The check is
 * against the upstream path itself (the fork's own dirs never appear in an
 * upstream diff, but upstream adopting Go/Vite/npm or editing a file the fork
 * rewrote would land exactly on these prefixes).
 */
export function highConflictHits(changes) {
  const hits = [];
  for (const { path } of changes) {
    const prefix = HIGH_CONFLICT_PATHS.find((p) => path === p || path.startsWith(p));
    if (prefix) hits.push({ upstreamPath: path, mapped: mapUpstreamPath(path) || '—', prefix });
  }
  return hits;
}

/** Parse `git diff --name-status` output into `[{ status, path }]`. */
export function parseNameStatus(output) {
  const changes = [];
  for (const line of String(output ?? '').split('\n')) {
    const m = line.match(/^([AMDRTC])\t(.+)$/);
    if (m) changes.push({ status: m[1], path: m[2] });
  }
  return changes;
}

/** Whether a path is a text asset whose line count is worth reporting. */
export function isTextAsset(path) {
  return /\.(txt|md|csv|json|html)$/i.test(path);
}

/** Render the full Markdown report from a prebuilt model. */
export function renderReport(model) {
  const {
    baseline, target, forkHead, commits, leftRight, insertions, deletions,
    changes, warnings, dataAssets, openPrs, prError,
  } = model;

  const byCategory = new Map();
  for (const c of changes) {
    const list = byCategory.get(c.category) || [];
    list.push(c);
    byCategory.set(c.category, list);
  }

  const lines = [];
  const push = (s) => lines.push(s);

  push('# 上游同步差异报告');
  push('');
  push(`- 生成时间：${new Date().toISOString()}`);
  push(`- 基线（上次同步到的上游 commit）：\`${baseline}\``);
  push(`- 目标：\`${target}\``);
  push(`- fork HEAD：\`${forkHead}\``);
  push(`- 分叉计数（\`git rev-list --left-right --count ${forkHead}...${target}\`）：fork 领先 ${leftRight[0]}、落后上游 ${leftRight[1]}`);
  push('');
  push('## 待同步提交');
  push('');
  if (commits.length === 0) {
    push('（无）——基线已与目标重合。');
  } else {
    for (const c of commits) push(`- \`${c.hash}\` ${c.subject}`);
  }
  push('');
  push('## 规模');
  push('');
  push(`- 变更文件：${changes.length} 个`);
  push(`- 行数：+${insertions} / -${deletions}`);
  push('');

  if (warnings.length > 0) {
    push('## 告警');
    push('');
    for (const w of warnings) push(`- **${w.kind}**：${w.message}`);
    push('');
  }

  push('## 按类别归类');
  push('');
  push('| 类别 | 文件数 |');
  push('| --- | ---: |');
  for (const cat of Object.values(CATEGORIES)) {
    const list = byCategory.get(cat) || [];
    if (list.length > 0) push(`| ${cat} | ${list.length} |`);
  }
  push('');

  push('## 文件明细');
  push('');
  push('| 状态 | 上游路径 | fork 落点 | 类别 | 备注 |');
  push('| --- | --- | --- | --- | --- |');
  for (const cat of Object.values(CATEGORIES)) {
    const list = byCategory.get(cat) || [];
    for (const c of list) {
      const note = c.diverged ? `⚠️ 本 fork 已改：${c.diverged}` : '';
      push(`| ${c.status} | \`${c.path}\` | \`${c.mapped || '—'}\` | ${c.category} | ${note} |`);
    }
  }
  push('');

  if (dataAssets && dataAssets.length > 0) {
    push('## 数据资产体积（许可证/打包前需评估）');
    push('');
    push('| 上游路径 | 字节 | 行数 |');
    push('| --- | ---: | ---: |');
    for (const a of dataAssets) push(`| \`${a.path}\` | ${a.bytes} | ${a.lines ?? '—'} |`);
    push('');
  }

  if (openPrs !== undefined) {
    push(renderOpenPrs(openPrs));
    push('');
  }
  if (prError) {
    push('## 开放 PR 抓取');
    push('');
    push(`⚠️ 抓取失败：${prError}（网络不通或 API 限流时可用 --no-prs 跳过）`);
    push('');
  }

  return lines.join('\n');
}

/** Fork-relevance notes for one open upstream PR (pure, unit-tested). */
export function summarizePr(pr) {
  const files = pr?.files ?? [];
  const diverged = files.filter((f) => Object.prototype.hasOwnProperty.call(DIVERGED_PATHS, f));
  const conflicts = files.filter((f) => HIGH_CONFLICT_PATHS.some((p) => f === p || f.startsWith(p)));
  return { diverged, conflicts };
}

/** Render the open-PR watch section of the report (pure, unit-tested). */
export function renderOpenPrs(prs) {
  const lines = ['## 开放 PR（未并入 main，需逐条 triage）', ''];
  if (!prs || prs.length === 0) {
    lines.push('（无开放 PR）');
    return lines.join('\n');
  }
  lines.push('| PR | 标题 | 作者 | head 分支 | 文件数 | 备注 |');
  lines.push('| ---: | --- | --- | --- | ---: | --- |');
  for (const pr of prs) {
    const { diverged, conflicts } = summarizePr(pr);
    const notes = [];
    if (diverged.length) notes.push(`⚠️ 触及 fork 已改：\`${diverged.join('`, `')}\``);
    if (conflicts.length) notes.push(`⚠️ 触及 fork 自有路径：\`${conflicts.join('`, `')}\``);
    const title = String(pr.title ?? '').replace(/\|/g, '\\|').replace(/`/g, "'");
    const changed = pr.changedFiles ?? (pr.files ? pr.files.length : '—');
    lines.push(`| [#${pr.number}](${pr.url}) | ${title} | \`${pr.author}\` | \`${pr.headRef}\` | ${changed} | ${notes.join('；')} |`);
  }
  return lines.join('\n');
}

async function fetchJson(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'folio-upstream-diff', Accept: 'application/vnd.github+json' },
  });
  if (!res.ok) throw new Error(`GitHub API ${res.status}: ${url}`);
  return res.json();
}

/**
 * Fetch open upstream PRs (base `main`) plus each one's changed files.
 * Public repo, unauthenticated GitHub REST: the list is one call, files are
 * one call per PR. A per-PR failure only drops that PR's file list; a total
 * failure (offline / rate-limited) is reported by the caller.
 */
export async function fetchOpenPrs({ owner = UPSTREAM_OWNER, repo = UPSTREAM_REPO, base = 'main' } = {}) {
  const list = await fetchJson(
    `${GITHUB_API}/repos/${owner}/${repo}/pulls?state=open&per_page=100`,
  );
  const open = list
    .filter((p) => p.base?.ref === base)
    .sort((a, b) => a.number - b.number);
  const out = [];
  for (const p of open) {
    let files = null;
    try {
      const f = await fetchJson(
        `${GITHUB_API}/repos/${owner}/${repo}/pulls/${p.number}/files?per_page=100`,
      );
      files = f.map((x) => x.filename);
    } catch {
      files = null;
    }
    out.push({
      number: p.number,
      title: p.title,
      author: p.user?.login ?? 'unknown',
      headRef: p.head?.ref ?? '',
      draft: Boolean(p.draft),
      url: p.html_url,
      files,
      changedFiles: files ? files.length : null,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// CLI (only runs when invoked directly; never on import).
// ---------------------------------------------------------------------------

function git(args, root) {
  // Large data assets (assets/about/*.txt are 10s of thousands of lines) blow
  // past execFileSync's default 1 MiB buffer; raise it so `show`/`cat-file`
  // never get killed mid-read.
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }).trim();
}

function parseArgs(argv) {
  const args = { baseline: null, target: DEFAULT_TARGET, write: false, fetch: true, prs: true };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--baseline') args.baseline = argv[++i];
    else if (a === '--target') args.target = argv[++i];
    else if (a === '--write') args.write = true;
    else if (a === '--no-fetch') args.fetch = false;
    else if (a === '--no-prs') args.prs = false;
    else if (a === '--help' || a === '-h') return { help: true };
  }
  return args;
}

/** Normalise a remote URL for comparison (trailing `.git` is equivalent). */
export function normalizeUrl(u) {
  return String(u ?? '').trim().replace(/\.git$/, '');
}

function readStateBaseline(root) {
  const statePath = resolve(root, 'scripts', 'upstream-sync.state.json');
  if (!existsSync(statePath)) return null;
  try {
    const state = JSON.parse(readFileSync(statePath, 'utf8'));
    return typeof state?.lastSyncedUpstream === 'string' && state.lastSyncedUpstream
      ? state.lastSyncedUpstream
      : null;
  } catch {
    return null;
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(`usage: node scripts/upstream-diff.mjs [--baseline <sha>] [--target <ref>] [--write] [--no-fetch] [--no-prs]

  --baseline <sha>  last upstream commit synced to (default: scripts/upstream-sync.state.json
                    then ${DEFAULT_BASELINE.slice(0, 7)}, the first-sync merge-base)
  --target <ref>    upstream ref to diff against (default: ${DEFAULT_TARGET})
  --write           also write the report to docs/sync-reports/YYYY-MM-DD-<sha>.md
  --no-fetch        skip fetching upstream (assume refs are current)
  --no-prs          skip querying GitHub for open upstream PRs (offline / API rate limit)

Read-only: ensures the upstream remote, fetches it, computes the diff, lists open
upstream PRs (base main) and prints a Markdown report. Never changes tracked code,
never commits, never merges.`);
    process.exit(0);
  }

  // Ensure the upstream remote points at the canonical URL.
  const remotes = git(['remote', '-v'], root);
  const upstreamLine = remotes.split('\n').find((l) => l.startsWith('upstream\t') || l.startsWith('upstream '));
  const currentUrl = upstreamLine ? upstreamLine.split(/\s+/)[1] : null;
  if (!upstreamLine) {
    console.error('adding missing upstream remote:', UPSTREAM_URL);
    execFileSync('git', ['remote', 'add', 'upstream', UPSTREAM_URL], { cwd: root, stdio: 'inherit' });
  } else if (currentUrl && normalizeUrl(currentUrl) !== normalizeUrl(UPSTREAM_URL)) {
    console.error(`upstream remote points elsewhere (${currentUrl}); fixing to ${UPSTREAM_URL}`);
    execFileSync('git', ['remote', 'set-url', 'upstream', UPSTREAM_URL], { cwd: root, stdio: 'inherit' });
  }

  if (args.fetch) {
    console.error('fetching upstream …');
    execFileSync('git', ['fetch', 'upstream', '--tags', '--prune'], { cwd: root, stdio: 'inherit' });
  }

  const baseline = args.baseline || readStateBaseline(root) || DEFAULT_BASELINE;
  const target = args.target;
  const forkHead = git(['rev-parse', '--short=8', 'HEAD'], root);

  const commits = git(['log', '--format=%H %s', `${baseline}..${target}`], root)
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const [hash, ...rest] = l.split(' ');
      return { hash: hash.slice(0, 8), subject: rest.join(' ') };
    });

  const leftRight = git(['rev-list', '--left-right', '--count', `HEAD...${target}`], root)
    .split(/\s+/)
    .map(Number);

  const nameStatus = git(['diff', '--name-status', `${baseline}..${target}`], root);
  const changes = parseNameStatus(nameStatus);

  const numstat = git(['diff', '--numstat', `${baseline}..${target}`], root);
  let insertions = 0;
  let deletions = 0;
  for (const line of numstat.split('\n')) {
    const m = line.match(/^(\d+)\t(\d+)\t/);
    if (m) {
      insertions += Number(m[1]);
      deletions += Number(m[2]);
    }
  }

  const exists = (rel) => existsSync(resolve(root, rel));
  const classified = classifyAll(changes, exists);

  // Data-asset volume (bytes + line count for text assets).
  const dataAssets = [];
  for (const c of classified) {
    if (c.category === CATEGORIES.DATA_ASSET || c.category === CATEGORIES.DATA_ASSET_DELETE) {
      if (c.status === 'D') {
        dataAssets.push({ path: c.path, bytes: '（上游已删除）', lines: null });
        continue;
      }
      const bytes = git(['cat-file', '-s', `${target}:${c.path}`], root);
      let lines = null;
      if (isTextAsset(c.path)) {
        const content = git(['show', `${target}:${c.path}`], root);
        lines = content === '' ? 0 : content.split('\n').length;
      }
      dataAssets.push({ path: c.path, bytes: Number(bytes), lines });
    }
  }

  const warnings = [];
  for (const c of classified) {
    if (c.category === CATEGORIES.UNMAPPED) {
      warnings.push({ kind: '未映射', message: `\`${c.path}\` 不在映射表内，需人工补充映射规则` });
    }
    if (c.diverged) {
      warnings.push({ kind: '本 fork 已改', message: `\`${c.path}\` 在 SPA 重构中被修改，上游 diff 需手工套用并核对` });
    }
  }
  const conflicts = highConflictHits(changes);
  for (const hit of conflicts) {
    warnings.push({ kind: '高冲突路径', message: `\`${hit.upstreamPath}\` → \`${hit.mapped}\` 落在 fork 自有路径 \`${hit.prefix}\` 上，禁止覆盖` });
  }
  const huge = dataAssets.filter((a) => typeof a.bytes === 'number' && a.bytes > 1_000_000);
  for (const a of huge) {
    warnings.push({ kind: '大资产', message: `\`${a.path}\` 约 ${(a.bytes / 1_000_000).toFixed(1)} MB，评估是否进主包/SW 预缓存` });
  }

  // Open upstream PRs (base main) not yet in the mirrored main — the report
  // lists them so each sync round triages them alongside the merged commits.
  let openPrs;
  let prError = null;
  if (args.prs) {
    try {
      openPrs = await fetchOpenPrs();
    } catch (err) {
      prError = err instanceof Error ? err.message : String(err);
    }
  }

  const report = renderReport({
    baseline, target, forkHead, commits, leftRight, insertions, deletions,
    changes: classified, warnings, dataAssets, openPrs, prError,
  });

  console.log(report);

  if (args.write) {
    const dir = resolve(root, 'docs', 'sync-reports');
    mkdirSync(dir, { recursive: true });
    const targetShort = git(['rev-parse', '--short=8', target], root);
    const date = new Date().toISOString().slice(0, 10);
    const out = resolve(dir, `${date}-${targetShort}.md`);
    writeFileSync(out, report);
    console.error(`report written to ${out}`);
  }
}
