import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { fingerprintBlob, fingerprintBytes, sha256Hex } from '@/sync/fingerprint';

const enc = (s: string) => new TextEncoder().encode(s);
const hex = (s: string) => createHash('sha256').update(s).digest('hex');

describe('fingerprint', () => {
  it('hashes bytes as lowercase sha256 hex', async () => {
    expect(await sha256Hex(enc('hello'))).toBe(hex('hello'));
  });

  it('produces a sha256:size fingerprint for bytes', async () => {
    expect(await fingerprintBytes(enc('hello'))).toBe(`${hex('hello')}:5`);
  });

  it('produces a sha256:size fingerprint for a blob', async () => {
    expect(await fingerprintBlob(new Blob(['abc']))).toBe(`${hex('abc')}:3`);
  });

  it('differs for different content of the same size', async () => {
    const a = await fingerprintBytes(enc('ab'));
    const b = await fingerprintBytes(enc('cd'));
    expect(a).not.toBe(b);
    expect(a.endsWith(':2')).toBe(true);
    expect(b.endsWith(':2')).toBe(true);
  });
});
