/**
 * DO-891 regression: opening a dictionary volume must not go through
 * store.getFile(meta.id) — a lexicon entry's meta.id (~dict/<id>/<vol+1>) is
 * not the key library.js stores under (~dict/<id>/<v>/<part>). Upstream keeps
 * an overridable bringDoc()/letDocsGo() pair on Reader; LexiconReader serves
 * the already-downloaded blob and never destroys the shared volume doc.
 *
 * The 2027-01-01 port dropped that indirection, so every dictionary lookup
 * ended with "The PDF file for this book is missing." These tests pin both
 * the base behaviour and the override wiring.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const getFile = vi.fn();
const openBookPdf = vi.fn();
const hire = vi.fn();
vi.mock('@/engine/store.js', () => ({
  getFile: (...a: unknown[]) => getFile(...a),
  putBook: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/engine/pdfdoc.js', () => ({
  openBookPdf: (...a: unknown[]) => openBookPdf(...a),
  renderQueue: { cancelWhere: vi.fn() },
  readOutline: vi.fn().mockResolvedValue([]),
}));
vi.mock('@/engine/painter.js', () => ({
  Painter: { hire: (...a: unknown[]) => hire(...a) },
}));

import { Reader } from '@/engine/reader.js';

const lexiconSrc = readFileSync(resolve(__dirname, '../src/engine/lexicon.js'), 'utf8');

describe('Reader.bringDoc (base: a shelf book)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('resolves [doc, painter] from the stored blob', async () => {
    const blob = new Blob([new Uint8Array([1, 2, 3])], { type: 'application/pdf' });
    getFile.mockResolvedValue(blob);
    openBookPdf.mockResolvedValue({ doc: true });
    hire.mockResolvedValue({ painter: true });
    const r = Object.create(Reader.prototype) as Reader;
    r.meta = { id: 'book-1' } as never;
    const [doc, painter] = await r.bringDoc();
    expect(getFile).toHaveBeenCalledWith('book-1');
    expect(openBookPdf).toHaveBeenCalledTimes(1);
    expect(new Uint8Array(openBookPdf.mock.calls[0][0])).toEqual(new Uint8Array([1, 2, 3]));
    expect(hire).toHaveBeenCalledWith(blob, r.meta);
    expect(doc).toEqual({ doc: true });
    expect(painter).toEqual({ painter: true });
  });

  it('rejects with pdfMissing when the file is not stored', async () => {
    getFile.mockResolvedValue(null);
    const r = Object.create(Reader.prototype) as Reader;
    r.meta = { id: 'gone' } as never;
    await expect(r.bringDoc()).rejects.toThrow(/PDF file .* missing/i);
    expect(openBookPdf).not.toHaveBeenCalled();
  });

  it('letDocsGo destroys docs and lets painters leave', () => {
    const r = Object.create(Reader.prototype) as Reader;
    const doc = { destroy: vi.fn() };
    const painter = { leave: vi.fn() };
    r.letDocsGo([doc] as never, [painter] as never);
    expect(doc.destroy).toHaveBeenCalledTimes(1);
    expect(painter.leave).toHaveBeenCalledTimes(1);
  });
});

describe('the bringDoc indirection (regression pin)', () => {
  it('Reader.open asks this.bringDoc(), never store.getFile directly', () => {
    const src = Reader.prototype.open.toString();
    expect(src).toContain('this.bringDoc(');
    expect(src).not.toContain('store.getFile');
  });

  it('the stale-visit cleanup and finishClose() go through this.letDocsGo', () => {
    const openSrc = Reader.prototype.open.toString();
    expect(openSrc).toContain('this.letDocsGo(');
    expect(Reader.prototype.finishClose.toString()).toContain('this.letDocsGo(');
  });

  it('LexiconReader overrides bringDoc to serve the lexicon blob, and keeps shared docs alive', () => {
    // LexiconReader is module-private: pin the override textually (it is what
    // the port dropped while leaving dead overrides behind).
    const cls = lexiconSrc.slice(lexiconSrc.indexOf(' LexiconReader'));
    expect(cls).toMatch(/bringDoc\(\)\s*\{\s*return this\.lexicon\.docsOf\(this\.entry\);?\s*\}/);
    expect(cls).toMatch(/letDocsGo\(\)\s*\{\s*\}/); // shared volume docs die with unbind(), not with a visit
  });
});
