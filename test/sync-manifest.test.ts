import { describe, expect, it } from 'vitest';
import { diffManifests, type LocalBookManifest } from '@/sync/manifest';
import type { BookManifest } from '@/api/book-sync';

function local(over: Partial<LocalBookManifest> = {}): LocalBookManifest {
  return {
    clientBookId: 'b1',
    fingerprint: 'fp',
    title: 'T',
    author: '',
    filename: 'a.pdf',
    mimeType: 'application/pdf',
    sizeBytes: 1,
    source: 'pdf',
    deleted: false,
    updatedAt: 1000,
    ...over,
  };
}

function server(over: Partial<BookManifest> = {}): BookManifest {
  return {
    id: 1,
    clientBookId: 'b1',
    fingerprint: 'fp',
    title: 'T',
    author: '',
    filename: 'a.pdf',
    mimeType: 'application/pdf',
    sizeBytes: 1,
    source: 'pdf',
    syncState: 'synced',
    deletedAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:01.000Z',
    ...over,
  };
}

describe('diffManifests', () => {
  it('pushes a brand-new local book', () => {
    const plan = diffManifests([local()], []);
    expect(plan.push.map((b) => b.clientBookId)).toEqual(['b1']);
    expect(plan.pull).toEqual([]);
  });

  it('pulls a brand-new server book', () => {
    const plan = diffManifests([], [server()]);
    expect(plan.pull.map((b) => b.clientBookId)).toEqual(['b1']);
    expect(plan.push).toEqual([]);
  });

  it('pushes when local is newer, pulls when server is newer', () => {
    const serverMs = Date.parse('2026-01-01T00:00:01.000Z');
    expect(diffManifests([local({ updatedAt: serverMs + 1 })], [server()]).push).toHaveLength(1);
    expect(diffManifests([local({ updatedAt: serverMs - 1 })], [server()]).pull).toHaveLength(1);
    expect(diffManifests([local({ updatedAt: serverMs })], [server()]).unchanged).toEqual(['b1']);
  });

  it('tombs tones a local delete of a server book', () => {
    const plan = diffManifests([local({ deleted: true })], [server()]);
    expect(plan.pushDeleted).toEqual(['b1']);
    expect(plan.removeLocal).toEqual([]);
  });

  it('does not tombstone a local delete the server never saw', () => {
    const plan = diffManifests([local({ deleted: true })], []);
    expect(plan.pushDeleted).toEqual([]);
  });

  it('server tombstone wins over a stale local copy', () => {
    const s = server({ deletedAt: '2026-01-02T00:00:00.000Z' });
    const plan = diffManifests([local()], [s]);
    expect(plan.removeLocal).toEqual(['b1']);
    expect(plan.push).toEqual([]);
  });

  it('ignores server tombstones that are already gone locally', () => {
    const s = server({ deletedAt: '2026-01-02T00:00:00.000Z' });
    const plan = diffManifests([], [s]);
    expect(plan.removeLocal).toEqual([]);
    expect(plan.pull).toEqual([]);
  });
});
