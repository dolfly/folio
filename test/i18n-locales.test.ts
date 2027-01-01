import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { enUS } from '@/i18n/locales/en-US';
import { zhCN } from '@/i18n/locales/zh-CN';

type Message = string | { one?: string; other: string };
type Node = Message | { [key: string]: Node };

function isPlural(v: unknown): v is { one?: string; other: string } {
  return typeof v === 'object' && v !== null && 'other' in v;
}

/** Every dotted leaf key under a dictionary node. */
function leafKeys(node: Node, prefix = ''): string[] {
  if (typeof node === 'string' || isPlural(node)) return [prefix];
  const out: string[] = [];
  for (const [k, v] of Object.entries(node)) out.push(...leafKeys(v as Node, prefix ? `${prefix}.${k}` : k));
  return out;
}

/** All `{param}` placeholders inside a message. */
function placeholders(msg: Message): string[] {
  const text = typeof msg === 'string' ? msg : [msg.one, msg.other].filter(Boolean).join(' ');
  return [...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]).sort();
}

function messageAt(node: Node, key: string): Message {
  let cur: Node = node;
  for (const part of key.split('.')) cur = (cur as Record<string, Node>)[part];
  return cur as Message;
}

describe('locale dictionaries', () => {
  it('zh-CN mirrors the en-US key schema exactly', () => {
    expect(leafKeys(zhCN).sort()).toEqual(leafKeys(enUS).sort());
  });

  it('every leaf keeps the same placeholders in both locales', () => {
    for (const key of leafKeys(enUS)) {
      const en = messageAt(enUS, key);
      const zh = messageAt(zhCN, key);
      expect(placeholders(zh), `placeholders differ at ${key}`).toEqual(placeholders(en));
    }
  });

  it('plural messages keep the same shape in both locales', () => {
    for (const key of leafKeys(enUS)) {
      const en = messageAt(enUS, key);
      const zh = messageAt(zhCN, key);
      expect(isPlural(zh), `plural shape differs at ${key}`).toBe(isPlural(en));
      if (isPlural(en) && isPlural(zh)) {
        expect('one' in zh).toBe('one' in en);
        expect(typeof zh.other).toBe('string');
      }
    }
  });

  it('every literal i18n key the settings/paper panel uses exists (G1 usage guard)', () => {
    // G1 regression: ui-panel.js referenced paper.* keys that never existed.
    // Scan the engine's panel source for literal t('...') keys and require each
    // one to be a leaf in the dictionary, so a stray key fails here, not at render.
    const src = readFileSync(fileURLToPath(new URL('../src/engine/ui-panel.js', import.meta.url)), 'utf8');
    const used = [...src.matchAll(/\bt\(['"]([^'"]+)['"]/g)].map((m) => m[1]);
    const have = new Set(leafKeys(enUS));
    const missing = [...new Set(used)].filter((k) => !have.has(k)).sort();
    expect(missing, 'engine i18n keys missing from the dictionary').toEqual([]);
  });
});
