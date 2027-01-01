import { describe, expect, it } from 'vitest';
import {
  CATEGORIES,
  classify,
  classifyAll,
  highConflictHits,
  isTextAsset,
  mapUpstreamPath,
  normalizeUrl,
  parseNameStatus,
  renderOpenPrs,
  renderReport,
  summarizePr,
} from '../scripts/upstream-diff.mjs';

/**
 * DO-885 upstream sync mechanism. The diff script is the single repeatable
 * gateway for porting proclus381/folio changes onto the `spa` rewrite line.
 * These tests pin the path mapping, the file classification, the conflict
 * warnings and the report rendering so the mechanism keeps agreeing with
 * docs/upstream-sync.md and the first-sync facts.
 */

describe('mapUpstreamPath', () => {
  it('maps top-level engine modules into src/engine', () => {
    expect(mapUpstreamPath('js/lexicon.js')).toBe('src/engine/lexicon.js');
    expect(mapUpstreamPath('js/shelf.js')).toBe('src/engine/shelf.js');
  });

  it('keeps the dict/ and find/ subdirectories', () => {
    expect(mapUpstreamPath('js/dict/search.js')).toBe('src/engine/dict/search.js');
    expect(mapUpstreamPath('js/find/worker.js')).toBe('src/engine/find/worker.js');
  });

  it('maps type/ modules into src/engine/type', () => {
    expect(mapUpstreamPath('js/type/compose.js')).toBe('src/engine/type/compose.js');
  });

  it('maps the stylesheet, service worker and entry html', () => {
    expect(mapUpstreamPath('css/app.css')).toBe('src/styles/app.css');
    expect(mapUpstreamPath('sw.js')).toBe('public/sw.js');
    expect(mapUpstreamPath('index.html')).toBe('index.html');
  });

  it('maps assets into public/assets', () => {
    expect(mapUpstreamPath('assets/about/about.txt')).toBe('public/assets/about/about.txt');
  });

  it('keeps desktop paths as-is (legacy Electron dir)', () => {
    expect(mapUpstreamPath('desktop/test/app.test.cjs')).toBe('desktop/test/app.test.cjs');
  });

  it('returns empty string for unknown paths', () => {
    expect(mapUpstreamPath('server/main.go')).toBe('');
  });
});

describe('classify', () => {
  it('classifies a modified engine file', () => {
    expect(classify('js/reader.js', 'M', () => true)).toBe(CATEGORIES.ENGINE_MODIFIED);
  });

  it('classifies an added engine file', () => {
    expect(classify('js/bookcase.js', 'A', () => false)).toBe(CATEGORIES.ENGINE_NEW);
  });

  it('flags an upstream deletion the fork still keeps as a refactor conflict', () => {
    expect(classify('js/shelfdeco.js', 'D', () => true)).toBe(CATEGORIES.REFACTOR_CONFLICT);
  });

  it('ignores an upstream deletion the fork never had', () => {
    expect(classify('js/shelfdeco.js', 'D', () => false)).toBe(CATEGORIES.IGNORE);
  });

  it('classifies added and deleted data assets separately', () => {
    expect(classify('assets/about/about.txt', 'A', () => false)).toBe(CATEGORIES.DATA_ASSET);
    expect(classify('assets/ui/boards.webp', 'D', () => true)).toBe(CATEGORIES.DATA_ASSET_DELETE);
  });

  it('classifies style / SW / entry / desktop', () => {
    expect(classify('css/app.css', 'M', () => true)).toBe(CATEGORIES.STYLE);
    expect(classify('sw.js', 'M', () => true)).toBe(CATEGORIES.SW_PWA);
    expect(classify('index.html', 'M', () => true)).toBe(CATEGORIES.ENTRY_HTML);
    expect(classify('desktop/releases/1.0.5.md', 'A', () => false)).toBe(CATEGORIES.DESKTOP_ONLY);
  });

  it('classifies an unmapped path', () => {
    expect(classify('server/tts.go', 'M', () => true)).toBe(CATEGORIES.UNMAPPED);
  });
});

describe('classifyAll', () => {
  it('attaches the mapped path and the fork-diverged note', () => {
    const [entry] = classifyAll([{ path: 'index.html', status: 'M' }], () => true);
    expect(entry.mapped).toBe('index.html');
    expect(entry.category).toBe(CATEGORIES.ENTRY_HTML);
    expect(entry.diverged).toContain('import map');
  });

  it('leaves diverged null for a file the fork did not change', () => {
    const [entry] = classifyAll([{ path: 'js/bookcase.js', status: 'A' }], () => false);
    expect(entry.diverged).toBeNull();
  });
});

describe('normalizeUrl', () => {
  it('strips a trailing .git', () => {
    expect(normalizeUrl('https://github.com/proclus381/folio.git')).toBe('https://github.com/proclus381/folio');
  });

  it('keeps a bare URL unchanged', () => {
    expect(normalizeUrl('https://github.com/proclus381/folio')).toBe('https://github.com/proclus381/folio');
  });

  it('tolerates an undefined value', () => {
    expect(normalizeUrl(undefined)).toBe('');
  });
});

describe('highConflictHits', () => {
  it('flags a change mapping onto a fork-owned path', () => {
    const hits = highConflictHits([{ path: 'server/tts.go', status: 'M' }]);
    expect(hits).toHaveLength(1);
    expect(hits[0].prefix).toBe('server/');
  });

  it('stays silent for ordinary engine changes', () => {
    expect(highConflictHits([{ path: 'js/shelf.js', status: 'M' }])).toEqual([]);
  });
});

describe('parseNameStatus', () => {
  it('parses git diff --name-status output and skips non-change lines', () => {
    const out = [
      'M\tjs/reader.js',
      'A\tjs/bookcase.js',
      'D\tjs/shelfdeco.js',
      'R100\tjs/a.js\tjs/b.js',
      '  (blank)  ',
      '69 files changed',
    ].join('\n');
    const changes = parseNameStatus(out);
    expect(changes).toEqual([
      { status: 'M', path: 'js/reader.js' },
      { status: 'A', path: 'js/bookcase.js' },
      { status: 'D', path: 'js/shelfdeco.js' },
    ]);
  });

  it('handles empty input', () => {
    expect(parseNameStatus('')).toEqual([]);
  });
});

describe('isTextAsset', () => {
  it('recognises text assets whose line count matters', () => {
    expect(isTextAsset('assets/about/about.txt')).toBe(true);
    expect(isTextAsset('desktop/releases/1.0.5.md')).toBe(true);
    expect(isTextAsset('assets/ui/tables.webp')).toBe(false);
  });
});

describe('summarizePr', () => {
  it('flags PR files that touch fork-diverged paths', () => {
    const { diverged } = summarizePr({ files: ['js/main.js', 'js/shelf.js'] });
    expect(diverged).toEqual(['js/main.js']);
  });

  it('flags PR files that touch fork-owned high-conflict paths', () => {
    const { conflicts } = summarizePr({ files: ['js/shelf.js', 'package.json'] });
    expect(conflicts).toEqual(['package.json']);
  });

  it('stays silent for ordinary engine-only PRs', () => {
    expect(summarizePr({ files: ['js/text.js', 'js/type/rtl.js'] })).toEqual({
      diverged: [],
      conflicts: [],
    });
  });

  it('tolerates a missing file list', () => {
    expect(summarizePr({ number: 1, title: 'x' })).toEqual({ diverged: [], conflicts: [] });
  });
});

describe('renderOpenPrs', () => {
  const prs = [
    {
      number: 9,
      title: 'Chinese and Japanese text',
      author: 'ailuckly',
      headRef: 'fix/cjk-export-backup',
      url: 'https://github.com/proclus381/folio/pull/9',
      files: ['js/text.js'],
      changedFiles: 1,
    },
    {
      number: 44,
      title: 'add sound effects and zoom',
      author: 'RevelioX',
      headRef: 'feat/audio&zoom',
      url: 'https://github.com/proclus381/folio/pull/44',
      files: ['js/main.js', 'sw.js'],
      changedFiles: 2,
    },
  ];

  it('renders one row per PR with the fork-relevance note', () => {
    const md = renderOpenPrs(prs);
    expect(md).toContain('开放 PR');
    expect(md).toContain('[#9](https://github.com/proclus381/folio/pull/9)');
    expect(md).toContain('Chinese and Japanese text');
    expect(md).toContain('触及 fork 已改：`js/main.js`, `sw.js`');
  });

  it('escapes a pipe inside a title', () => {
    const md = renderOpenPrs([{ ...prs[0], title: 'a | b' }]);
    expect(md).toContain('a \\| b');
  });

  it('renders an empty list as a no-open-PR note', () => {
    expect(renderOpenPrs([])).toContain('（无开放 PR）');
  });
});

describe('renderReport', () => {
  const model = {
    baseline: 'd973579d',
    target: 'upstream/main',
    forkHead: '5a9286e3',
    commits: [{ hash: 'a7417848', subject: 'desktop 1.0.4' }],
    leftRight: [54, 4],
    insertions: 139410,
    deletions: 889,
    changes: [
      { path: 'js/bookcase.js', status: 'A', mapped: 'src/engine/bookcase.js', category: CATEGORIES.ENGINE_NEW, diverged: null },
      { path: 'index.html', status: 'M', mapped: 'index.html', category: CATEGORIES.ENTRY_HTML, diverged: 'import map' },
    ],
    warnings: [{ kind: '本 fork 已改', message: '`index.html` diverged' }],
    dataAssets: [{ path: 'assets/about/about.txt', bytes: 1234567, lines: 71471 }],
  };

  it('renders the header facts, commit list and per-category counts', () => {
    const md = renderReport(model);
    expect(md).toContain('基线');
    expect(md).toContain('d973579d');
    expect(md).toContain('a7417848');
    expect(md).toContain('desktop 1.0.4');
    expect(md).toContain('+139410');
    expect(md).toContain('| 需移植-引擎层(新增) | 1 |');
  });

  it('renders warnings and the data-asset volume table', () => {
    const md = renderReport(model);
    expect(md).toContain('本 fork 已改');
    expect(md).toContain('数据资产体积');
    expect(md).toContain('71471');
  });
});
