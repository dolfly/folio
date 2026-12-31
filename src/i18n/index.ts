// A framework-agnostic, type-safe i18n module shared by the Vue shell and the
// vanilla-JS engine. The engine must not depend on the Vue runtime, so this
// module is plain TypeScript with a tiny reactive core (`ref` is the only Vue
// import, used purely so Vue components re-render when the locale changes).

import { ref, type Ref } from 'vue';
import { enUS, type Messages } from './locales/en-US';
import { zhCN } from './locales/zh-CN';

export type Locale = 'zh-CN' | 'en-US';
/** What the user picked in Settings; 'auto' means "follow the browser". */
export type LocalePreference = 'auto' | Locale;

export interface PluralMessage {
  one?: string;
  other: string;
}
export type Message = string | PluralMessage;

/** The storage key for the user's explicit language choice (a synced `folio.*` setting). */
export const LANGUAGE_KEY = 'folio.language';

/** A minimal Web Storage shape so tests (and Node) can pass a plain fake. */
export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const dictionaries: Record<Locale, Messages> = { 'en-US': enUS, 'zh-CN': zhCN };

/** The browser's localStorage when running in a browser; undefined in Node/tests. */
function browserStorage(): StorageLike | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    return window.localStorage;
  } catch {
    return undefined; // storage disabled / sandboxed iframe
  }
}

// ------------------------------------------------------------------ key type

type MessageValue = string | PluralMessage;

type Join<K, P> = K extends string ? (P extends string ? `${K}.${P}` : never) : never;

/** A dotted path to a leaf message in the schema (derived from the en-US dictionary). */
export type MessageKey = {
  [K in keyof Messages]: Messages[K] extends MessageValue ? K : Join<K, MessageKeyOf<Messages[K]>>;
}[keyof Messages];

type MessageKeyOf<T> = {
  [K in keyof T]: T[K] extends MessageValue ? K : Join<K, MessageKeyOf<T[K]>>;
}[keyof T];

// ------------------------------------------------------------------ state

/** The current resolved locale, reactive so Vue templates re-render on change. */
export const locale: Ref<Locale> = ref<Locale>('en-US');

type Listener = (next: Locale) => void;
const listeners = new Set<Listener>();

/** Watch for locale changes. Returns an unsubscribe function. */
export function onLocaleChange(cb: Listener): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

// ------------------------------------------------------------------ detection

/** Map a browser language tag to a supported locale: `zh*` → zh-CN, everything else → en-US. */
export function detectFromBrowser(browserLang?: string | null): Locale {
  const lang = (browserLang ?? (typeof navigator !== 'undefined' ? navigator.language : '') ?? '').toLowerCase();
  return lang.startsWith('zh') ? 'zh-CN' : 'en-US';
}

/** Resolve a preference to a concrete locale, falling back to the browser language. */
export function resolveLocale(pref: LocalePreference | null | undefined, browserLang?: string | null): Locale {
  if (pref === 'zh-CN' || pref === 'en-US') return pref;
  return detectFromBrowser(browserLang);
}

/** Read the persisted preference ('auto' when absent or invalid). */
export function getLocalePref(storage?: StorageLike): LocalePreference {
  try {
    const v = (storage ?? browserStorage())?.getItem(LANGUAGE_KEY);
    if (v === 'zh-CN' || v === 'en-US') return v;
  } catch {
    /* not readable — treat as auto */
  }
  return 'auto';
}

// ------------------------------------------------------------------ apply / persist

function notify(next: Locale) {
  locale.value = next;
  applyDocumentLang(next);
  for (const cb of [...listeners]) cb(next);
}

/** Persist an explicit choice and apply it immediately ('auto' clears the key). */
export function setLocalePref(pref: LocalePreference, storage?: StorageLike): void {
  try {
    const s = storage ?? browserStorage();
    if (pref === 'auto') s?.removeItem(LANGUAGE_KEY);
    else s?.setItem(LANGUAGE_KEY, pref);
  } catch {
    /* persistence is best-effort */
  }
  notify(resolveLocale(pref));
}

/** Apply a resolved locale without touching storage (used on boot). */
export function setLocale(next: Locale): void {
  notify(next);
}

/** Keep `<html lang>` in step so assistive tech and CSS pick the right language. */
export function applyDocumentLang(next: Locale): void {
  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.lang = next;
  }
}

/** Resolve and apply the initial locale from storage + browser language. */
export function initI18n(storage?: StorageLike, browserLang?: string | null): Locale {
  const next = resolveLocale(getLocalePref(storage), browserLang);
  applyDocumentLang(next);
  locale.value = next;
  return next;
}

// ------------------------------------------------------------------ translation

function lookup(dict: Messages, key: string): Message | undefined {
  let node: unknown = dict;
  for (const part of key.split('.')) {
    if (node == null || typeof node !== 'object') return undefined;
    node = (node as Record<string, unknown>)[part];
  }
  return typeof node === 'string' || (node != null && typeof node === 'object' && 'other' in (node as object))
    ? (node as Message)
    : undefined;
}

function numberParam(params?: Record<string, string | number>): number {
  if (!params) return 1;
  if (typeof params.n === 'number') return params.n;
  if (typeof params.count === 'number') return params.count;
  for (const v of Object.values(params)) if (typeof v === 'number') return v;
  return 1;
}

function formatMessage(msg: Message, loc: Locale, params?: Record<string, string | number>): string {
  let text: string;
  if (typeof msg === 'string') {
    text = msg;
  } else {
    const cat = new Intl.PluralRules(loc).select(numberParam(params));
    text = cat === 'one' && msg.one !== undefined ? msg.one : msg.other;
  }
  if (params) {
    for (const [k, v] of Object.entries(params)) text = text.split(`{${k}}`).join(String(v));
  }
  return text;
}

/** Translate a typed message key with optional `{param}` interpolation / pluralisation. */
export function t(key: MessageKey, params?: Record<string, string | number>): string {
  return translate(locale.value, key, params);
}

/** Untyped translation entry point (for the plain-JS engine and dynamic keys). */
export function tf(key: string, params?: Record<string, string | number>): string {
  return translate(locale.value, key, params);
}

function translate(loc: Locale, key: string, params?: Record<string, string | number>): string {
  const dict = dictionaries[loc] ?? enUS;
  const msg = lookup(dict, key);
  // A missing key is a bug the parity test catches; at runtime fall back to
  // the English message, then to the raw key, rather than printing `undefined`.
  if (msg === undefined) {
    const en = lookup(enUS, key);
    return en === undefined ? key : formatMessage(en, loc, params);
  }
  return formatMessage(msg, loc, params);
}

// ------------------------------------------------------------------ Intl helpers

/** Format a number in the current locale (thousands separators, digits). */
export function formatNumber(n: number): string {
  return new Intl.NumberFormat(locale.value).format(n);
}

/** Format a date in the current locale. */
export function formatDate(d: Date): string {
  return new Intl.DateTimeFormat(locale.value).format(d);
}

// ------------------------------------------------------------------ Vue

/** The current resolved locale. */
export function getLocale(): Locale {
  return locale.value;
}

/** A tiny composable so Vue components get a reactive `t` + the live locale. */
export function useI18n() {
  return { t, tf, locale, setLocalePref, getLocale };
}
