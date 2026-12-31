// The book cloud-sync engine (DO-888): orchestrates a sync round by diffing
// manifests, then pushing/pulling state and assets through a serial outbox so
// large blobs never upload concurrently. Everything this class touches is
// injected (client + adapter + outbox), so it runs in Node tests without
// IndexedDB or a browser.

import type { BookManifest, BookManifestInput, BookSyncClient } from '@/api/book-sync';
import { fingerprintBlob } from './fingerprint';
import { diffManifests, type LocalBookManifest } from './manifest';
import { mergeBookState, type MergedBookState, type LocalBookState } from './merge';
import { Outbox, type DrainResult } from './outbox';

/** Asset kinds that carry book content and are synced by default. */
export const CONTENT_ASSET_KINDS = [
  'original',
  'converted_pdf',
  'source',
  'typeset_map',
  'full_text',
] as const;

/**
 * The storage seam the engine writes through. The production implementation
 * reads/writes IndexedDB (`folio-library` / `folio-text`) and `folio.*` keys;
 * tests use an in-memory fake.
 */
export interface SyncAdapter {
  listLocalBooks(): Promise<LocalBookManifest[]>;
  /** Asset kinds this device holds for a book. */
  listLocalAssetKinds(clientBookId: string): Promise<string[]>;
  /** Read a local asset blob, or null when absent. */
  readAsset(clientBookId: string, kind: string): Promise<Blob | null>;
  writeAsset(clientBookId: string, kind: string, blob: Blob): Promise<void>;
  readLocalState(clientBookId: string): Promise<LocalBookState>;
  writeBook(manifest: BookManifest): Promise<void>;
  writeState(clientBookId: string, state: MergedBookState): Promise<void>;
  removeBook(clientBookId: string): Promise<void>;
}

export interface SyncEvent {
  type: 'plan' | 'manifests-pushed' | 'book-pushed' | 'book-pulled' | 'book-removed' | 'failed' | 'done';
  bookId?: string;
  error?: unknown;
}

export interface SyncReport {
  pushed: string[];
  pulled: string[];
  removed: string[];
  failed: string[];
}

export interface BookSyncEngineOptions {
  /** Asset kinds to sync; defaults to CONTENT_ASSET_KINDS. */
  assetKinds?: readonly string[];
  /** Outbox to use; a default one is created when omitted. */
  outbox?: Outbox;
  onEvent?: (e: SyncEvent) => void;
}

function manifestInput(l: LocalBookManifest): BookManifestInput {
  return {
    clientBookId: l.clientBookId,
    fingerprint: l.fingerprint,
    title: l.title,
    author: l.author,
    filename: l.filename,
    mimeType: l.mimeType,
    sizeBytes: l.sizeBytes,
    source: l.source,
  };
}

const EMPTY_INPUT: Omit<BookManifestInput, 'clientBookId' | 'deleted'> = {
  fingerprint: '',
  title: '',
  author: '',
  filename: '',
  mimeType: '',
  sizeBytes: 0,
  source: '',
};

export class BookSyncEngine {
  private readonly assetKinds: readonly string[];
  private readonly outbox: Outbox;
  private readonly onEvent?: (e: SyncEvent) => void;

  constructor(
    private readonly client: BookSyncClient,
    private readonly adapter: SyncAdapter,
    opts: BookSyncEngineOptions = {},
  ) {
    this.assetKinds = opts.assetKinds ?? CONTENT_ASSET_KINDS;
    this.onEvent = opts.onEvent;
    this.outbox = opts.outbox ?? new Outbox();
  }

  /** Run one sync round against the signed-in token. */
  async syncNow(token: string): Promise<SyncReport> {
    const report: SyncReport = { pushed: [], pulled: [], removed: [], failed: [] };

    const local = await this.adapter.listLocalBooks();
    const server = await this.client.listManifest(token);
    const plan = diffManifests(local, server);
    this.onEvent?.({ type: 'plan' });

    // 1. Push manifests (upserts + soft-delete tombstones).
    const inputs: BookManifestInput[] = [
      ...plan.push.map(manifestInput),
      ...plan.pushDeleted.map((clientBookId) => ({ ...EMPTY_INPUT, clientBookId, deleted: true })),
    ];
    const pushedManifests = inputs.length ? await this.client.putManifest(token, inputs) : [];
    const serverIdByClient = new Map<string, number>();
    for (const m of pushedManifests) {
      if (m.clientBookId && !m.deletedAt) serverIdByClient.set(m.clientBookId, m.id);
    }
    this.onEvent?.({ type: 'manifests-pushed' });

    // 2. Serial work: push local books, pull remote books, remove tombstones.
    for (const l of plan.push) {
      this.outbox.enqueue(`push:${l.clientBookId}`, async () => {
        const serverId = serverIdByClient.get(l.clientBookId);
        if (serverId !== undefined) {
          await this.pushStateAndAssets(token, l, serverId);
        }
        report.pushed.push(l.clientBookId);
        this.onEvent?.({ type: 'book-pushed', bookId: l.clientBookId });
      });
    }

    for (const s of plan.pull) {
      this.outbox.enqueue(`pull:${s.clientBookId}`, async () => {
        await this.pullBook(token, s);
        report.pulled.push(s.clientBookId);
        this.onEvent?.({ type: 'book-pulled', bookId: s.clientBookId });
      });
    }

    for (const id of plan.removeLocal) {
      this.outbox.enqueue(`remove:${id}`, async () => {
        await this.adapter.removeBook(id);
        report.removed.push(id);
        this.onEvent?.({ type: 'book-removed', bookId: id });
      });
    }

    const drained: DrainResult = await this.outbox.drain();
    report.failed = drained.failed;
    this.onEvent?.({ type: 'done' });
    return report;
  }

  private async pushStateAndAssets(token: string, local: LocalBookManifest, serverId: number): Promise<void> {
    const state = await this.adapter.readLocalState(local.clientBookId);
    await this.client.putState(token, serverId, {
      settings: state.settings,
      readingState: state.readingState,
      annotations: state.annotations,
    });

    const serverAssets = await this.client.listAssets(token, serverId);
    const byKind = new Map(serverAssets.map((a) => [a.kind, a]));
    const localKinds = await this.adapter.listLocalAssetKinds(local.clientBookId);
    for (const kind of this.assetKinds) {
      if (!localKinds.includes(kind)) continue;
      const blob = await this.adapter.readAsset(local.clientBookId, kind);
      if (!blob) continue;
      const fp = await fingerprintBlob(blob);
      const sha = fp.split(':')[0];
      const existing = byKind.get(kind);
      if (existing && existing.sha256 === sha && existing.sizeBytes === blob.size) continue;
      await this.client.uploadAsset(token, serverId, kind, blob);
    }
  }

  private async pullBook(token: string, manifest: BookManifest): Promise<void> {
    const local = await this.adapter.readLocalState(manifest.clientBookId);
    const remote = await this.client.getState(token, manifest.id);
    const merged = mergeBookState(local, {
      settings: remote.settings,
      readingState: remote.readingState,
      annotations: remote.annotations,
      updatedAt: remote.updatedAt,
    });
    await this.adapter.writeState(manifest.clientBookId, merged);

    const assets = await this.client.listAssets(token, manifest.id);
    for (const a of assets) {
      if (!this.assetKinds.includes(a.kind)) continue;
      const blob = await this.client.downloadAsset(token, manifest.id, a.kind);
      await this.adapter.writeAsset(manifest.clientBookId, a.kind, blob);
    }

    await this.adapter.writeBook(manifest);
  }
}
