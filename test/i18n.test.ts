import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  detectFromBrowser,
  formatNumber,
  getLocale,
  getLocalePref,
  initI18n,
  LANGUAGE_KEY,
  onLocaleChange,
  resolveLocale,
  setLocale,
  setLocalePref,
  t,
  tf,
  type Locale,
  type StorageLike,
} from '@/i18n';

class MemoryStorage implements StorageLike {
  private map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
}

/** A minimal `document.documentElement` shim so applyDocumentLang can be observed. */
function stubDocument() {
  const html = { lang: 'en-US' } as HTMLElement & { lang: string };
  const g = globalThis as unknown as { document: { documentElement: { lang: string } } };
  g.document = { documentElement: html };
  return html;
}

/** Stub `window.localStorage` so the engine's storage-less call path can be observed. */
function stubWindow(storage = new MemoryStorage()): MemoryStorage {
  const g = globalThis as unknown as { window?: { localStorage: MemoryStorage } };
  g.window = { localStorage: storage };
  return storage;
}

function clearWindow(): void {
  const g = globalThis as unknown as { window?: unknown };
  delete g.window;
}

describe('detectFromBrowser', () => {
  it('maps any zh* tag to zh-CN', () => {
    expect(detectFromBrowser('zh')).toBe('zh-CN');
    expect(detectFromBrowser('zh-CN')).toBe('zh-CN');
    expect(detectFromBrowser('zh-TW')).toBe('zh-CN');
    expect(detectFromBrowser('ZH-Hans')).toBe('zh-CN');
  });

  it('maps everything else to en-US', () => {
    expect(detectFromBrowser('en-US')).toBe('en-US');
    expect(detectFromBrowser('en-GB')).toBe('en-US');
    expect(detectFromBrowser('fr-FR')).toBe('en-US');
    expect(detectFromBrowser('ja')).toBe('en-US');
    expect(detectFromBrowser(null)).toBe('en-US');
    expect(detectFromBrowser(undefined)).toBe('en-US');
  });
});

describe('resolveLocale', () => {
  it('an explicit preference always wins', () => {
    expect(resolveLocale('zh-CN', 'en-US')).toBe('zh-CN');
    expect(resolveLocale('en-US', 'zh-CN')).toBe('en-US');
  });

  it('auto falls back to the browser language', () => {
    expect(resolveLocale('auto', 'zh-CN')).toBe('zh-CN');
    expect(resolveLocale('auto', 'en-US')).toBe('en-US');
    expect(resolveLocale(undefined, 'zh-CN')).toBe('zh-CN');
    expect(resolveLocale(null, 'fr')).toBe('en-US');
  });
});

describe('getLocalePref / setLocalePref', () => {
  it('reads a valid persisted preference and treats anything else as auto', () => {
    const s = new MemoryStorage();
    expect(getLocalePref(s)).toBe('auto');
    s.setItem(LANGUAGE_KEY, 'zh-CN');
    expect(getLocalePref(s)).toBe('zh-CN');
    s.setItem(LANGUAGE_KEY, 'bogus');
    expect(getLocalePref(s)).toBe('auto');
  });

  it('persists an explicit choice and clears the key on auto', () => {
    const s = new MemoryStorage();
    setLocalePref('zh-CN', s);
    expect(s.getItem(LANGUAGE_KEY)).toBe('zh-CN');
    setLocalePref('auto', s);
    expect(s.getItem(LANGUAGE_KEY)).toBeNull();
  });
});

describe('setLocalePref side effects', () => {
  const html = stubDocument();
  const off = onLocaleChange(() => {});
  let last: Locale | null = null;
  let unsub: () => void = () => {};

  beforeEach(() => {
    last = null;
    unsub = onLocaleChange((l) => (last = l));
  });
  afterEach(() => {
    unsub();
    off();
  });

  it('updates the reactive locale and <html lang>', () => {
    setLocalePref('zh-CN', new MemoryStorage());
    expect(getLocale()).toBe('zh-CN');
    expect(html.lang).toBe('zh-CN');
    expect(last).toBe('zh-CN');
  });

  it('setLocale applies without touching storage', () => {
    const s = new MemoryStorage();
    setLocale('en-US');
    setLocalePref('zh-CN', s);
    setLocale('en-US');
    expect(s.getItem(LANGUAGE_KEY)).toBe('zh-CN');
    expect(getLocale()).toBe('en-US');
    expect(html.lang).toBe('en-US');
  });
});

describe('initI18n', () => {
  it('resolves from storage, then browser', () => {
    const s = new MemoryStorage();
    expect(initI18n(s, 'zh-TW')).toBe('zh-CN');
    s.setItem(LANGUAGE_KEY, 'en-US');
    expect(initI18n(s, 'zh-CN')).toBe('en-US');
  });
});

describe('engine call path (no storage argument) defaults to window.localStorage', () => {
  afterEach(() => {
    clearWindow();
    setLocale('en-US');
  });

  it('setLocalePref without storage persists folio.language (DO-890 regression)', () => {
    const storage = stubWindow();
    initI18n(storage, 'en-US'); // app boot
    setLocalePref('zh-CN'); // engine settings click (ui-panel.js:335)
    expect(getLocale()).toBe('zh-CN'); // immediate effect
    expect(storage.getItem(LANGUAGE_KEY)).toBe('zh-CN'); // persisted for refresh
  });

  it('getLocalePref without storage reads the persisted choice (panel re-open)', () => {
    const storage = stubWindow();
    storage.setItem(LANGUAGE_KEY, 'zh-CN');
    expect(getLocalePref()).toBe('zh-CN'); // ui-panel.js:296
  });

  it('initI18n without storage restores the choice after a refresh', () => {
    stubWindow();
    setLocalePref('zh-CN'); // engine click (no storage)
    expect(initI18n(undefined, 'en-US')).toBe('zh-CN'); // simulated refresh
  });
});

describe('t / tf', () => {
  it('interpolates {param} placeholders', () => {
    expect(t('details.bookmarkPage', { page: 7 })).toBe('Bookmark, page 7');
  });

  it('selects the right plural form', () => {
    expect(tf('common.books', { n: 1 })).toBe('1 book');
    expect(tf('common.books', { n: 3 })).toBe('3 books');
  });

  it('falls back to the key when the key is unknown', () => {
    expect(tf('no.such.key')).toBe('no.such.key');
  });

  it('translates into zh-CN when the locale is set', () => {
    setLocale('zh-CN');
    try {
      expect(t('common.bookshelf')).toBe('书架');
    } finally {
      setLocale('en-US');
    }
  });
});

describe('formatNumber', () => {
  it('uses the active locale', () => {
    setLocale('en-US');
    expect(formatNumber(1234.5)).toBe('1,234.5');
    setLocale('zh-CN');
    try {
      expect(formatNumber(1234.5)).toBe('1,234.5');
    } finally {
      setLocale('en-US');
    }
  });
});
