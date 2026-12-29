import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { watchSettings } from '@/api/sync-watch';

class MemoryStorage {
  private map = new Map<string, string>();
  get length() {
    return this.map.size;
  }
  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null;
  }
  getItem(key: string): string | null {
    return this.map.has(key) ? (this.map.get(key) as string) : null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
}

describe('watchSettings', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('debounces writes to a synced key into one callback', () => {
    const s = new MemoryStorage();
    const cb = vi.fn();
    watchSettings(s, cb, 800);

    s.setItem('folio.theme', 'dark');
    s.setItem('folio.shelf', 'a');
    expect(cb).not.toHaveBeenCalled();
    vi.advanceTimersByTime(800);
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it('ignores non-synced keys', () => {
    const s = new MemoryStorage();
    const cb = vi.fn();
    watchSettings(s, cb, 800);

    s.setItem('auth.session', '{"token":"t"}');
    s.setItem('folio.hint.welcome', 'true');
    s.setItem('unrelated', 'x');
    vi.advanceTimersByTime(1000);
    expect(cb).not.toHaveBeenCalled();
  });

  it('fires on removal of a synced key', () => {
    const s = new MemoryStorage();
    const cb = vi.fn();
    watchSettings(s, cb, 800);

    s.removeItem('folio.theme');
    vi.advanceTimersByTime(800);
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it('restores the original methods when uninstalled', () => {
    const s = new MemoryStorage();
    const cb = vi.fn();
    const stop = watchSettings(s, cb, 800);

    stop();
    s.setItem('folio.theme', 'dark');
    vi.advanceTimersByTime(1000);
    expect(cb).not.toHaveBeenCalled();
    // the original setItem still stores the value
    expect(s.getItem('folio.theme')).toBe('dark');
  });
});
