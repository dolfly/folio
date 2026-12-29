import { describe, it, expect } from 'vitest';
import { zip, unzip } from '@/engine/zip.js';

const blob = (text: string) => new Blob([text], { type: 'text/plain' });

describe('zip / unzip', () => {
  it('round-trips files with their names and contents', async () => {
    const archive = await zip([
      { name: 'a.txt', blob: blob('hello folio') },
      { name: 'dir/b.txt', blob: blob('') },
    ]);
    const out = await unzip(archive);

    expect([...out.keys()].sort()).toEqual(['a.txt', 'dir/b.txt']);
    expect(await out.get('a.txt')!.text()).toBe('hello folio');
    expect((await out.get('dir/b.txt')!.arrayBuffer()).byteLength).toBe(0);
  });

  it('stores an empty archive', async () => {
    const archive = await zip([]);
    const out = await unzip(archive);
    expect(out.size).toBe(0);
  });

  it('rejects data that is not a ZIP file', async () => {
    await expect(unzip(blob('this is not a zip'))).rejects.toThrow('not a ZIP file');
  });
});
