// Manifest reconciliation (DO-888): decide, from the local and server book
// manifests, what to push, what to pull, and what to remove. Everything here is
// pure and keyed by the stable clientBookId; the actual network and storage
// work lives in the sync engine.

import type { BookManifest } from '@/api/book-sync';

/** The client's view of a book's syncable metadata. */
export interface LocalBookManifest {
  clientBookId: string;
  fingerprint: string;
  title: string;
  author: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  source: string;
  /** Soft-delete marker: the book was removed locally. */
  deleted: boolean;
  /** Local change time, epoch milliseconds. */
  updatedAt: number;
}

/** What a sync round must do, in dependency order. */
export interface ManifestPlan {
  /** Local (non-deleted) books to upsert on the server. */
  push: LocalBookManifest[];
  /** clientBookIds to tombstone on the server (locally deleted). */
  pushDeleted: string[];
  /** Server books to download and apply locally. */
  pull: BookManifest[];
  /** clientBookIds to remove locally (server tombstone or metadata-only change). */
  removeLocal: string[];
  /** Matching pairs that need no work. */
  unchanged: string[];
}

/**
 * Diff local and server manifests into a plan.
 *
 * Resolution rules (documented in docs/cloud-sync.md):
 * - Identity is the stable clientBookId (the local book id `b<ts><rand>`).
 * - A server tombstone always wins: a stale device re-pushing a book that was
 *   deleted elsewhere is told to remove it locally, never to resurrect it.
 * - Metadata is last-write-wins by `updatedAt` (epoch ms).
 * - A local delete becomes a tombstone only when the server still holds an
 *   active copy; deleting a book the server never saw is a no-op.
 */
export function diffManifests(local: LocalBookManifest[], server: BookManifest[]): ManifestPlan {
  const plan: ManifestPlan = { push: [], pushDeleted: [], pull: [], removeLocal: [], unchanged: [] };

  const serverById = new Map<string, BookManifest>();
  for (const b of server) {
    if (b.clientBookId) serverById.set(b.clientBookId, b);
  }

  const seenServer = new Set<string>();
  for (const l of local) {
    const s = serverById.get(l.clientBookId);
    if (s) seenServer.add(l.clientBookId);

    if (l.deleted) {
      // Only tombstone a server copy that still exists actively.
      if (s && !s.deletedAt) plan.pushDeleted.push(l.clientBookId);
      continue;
    }

    if (!s) {
      plan.push.push(l);
    } else if (s.deletedAt) {
      // Server tombstone wins over a stale local copy.
      plan.removeLocal.push(l.clientBookId);
    } else if (l.updatedAt > serverTimeMs(s.updatedAt)) {
      plan.push.push(l);
    } else if (l.updatedAt < serverTimeMs(s.updatedAt)) {
      plan.pull.push(s);
    } else {
      plan.unchanged.push(l.clientBookId);
    }
  }

  // Server books with no local counterpart: pull new books, drop tombstones
  // whose local copy is already gone.
  for (const s of server) {
    if (s.clientBookId && !seenServer.has(s.clientBookId)) {
      if (!s.deletedAt) plan.pull.push(s);
    }
  }

  return plan;
}

/** Parse an RFC3339 server timestamp into epoch ms, 0 when unparseable. */
export function serverTimeMs(s: string): number {
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : 0;
}
