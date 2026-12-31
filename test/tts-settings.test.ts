import { describe, expect, it } from 'vitest';
import { CLOUD_FALLBACK_KEY, getCloudFallback, setCloudFallback, type StorageLike } from '@/tts/settings';

class FakeStorage implements StorageLike {
  private map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
}

describe('cloud fallback setting', () => {
  it('is off by default', () => {
    expect(getCloudFallback(new FakeStorage())).toBe(false);
  });

  it('turns on and off, stored as "1"/"0"', () => {
    const s = new FakeStorage();
    setCloudFallback(s, true);
    expect(s.getItem(CLOUD_FALLBACK_KEY)).toBe('1');
    expect(getCloudFallback(s)).toBe(true);
    setCloudFallback(s, false);
    expect(getCloudFallback(s)).toBe(false);
  });

  it('the key sits under folio. so it syncs with the other settings', () => {
    expect(CLOUD_FALLBACK_KEY.startsWith('folio.')).toBe(true);
  });
});
