import { describe, expect, it, vi } from 'vitest';
import { notifyLibraryChange, onLibraryChange, suppressLibraryChange } from '@/engine/store.js';

// DO-886 B3: the sync wiring re-runs on any library write. This pins the
// notification bus itself — that writes notify, that unsubscribe stops them,
// and (critically for loop prevention) that the adapter's pull write-back can
// suppress the notification across an async IndexedDB write.
describe('library change notification (DO-886 B3)', () => {
  it('notifies subscribers and unsubscribes', () => {
    const fn = vi.fn();
    const off = onLibraryChange(fn);
    notifyLibraryChange();
    expect(fn).toHaveBeenCalledTimes(1);
    off();
    notifyLibraryChange();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('swallows a throwing subscriber without breaking the others', () => {
    const ok = vi.fn();
    const offBad = onLibraryChange(() => {
      throw new Error('boom');
    });
    const offOk = onLibraryChange(ok);
    notifyLibraryChange();
    expect(ok).toHaveBeenCalledTimes(1);
    offBad();
    offOk();
  });

  it('suppresses a synchronous write-back', () => {
    const fn = vi.fn();
    const off = onLibraryChange(fn);
    suppressLibraryChange(() => notifyLibraryChange());
    expect(fn).not.toHaveBeenCalled();
    off();
  });

  it('suppresses an async write-back across the transaction gap', async () => {
    const fn = vi.fn();
    const off = onLibraryChange(fn);
    await suppressLibraryChange(async () => {
      await Promise.resolve();
      notifyLibraryChange();
    });
    expect(fn).not.toHaveBeenCalled();
    // Once the suppression window closes, writes notify again.
    notifyLibraryChange();
    expect(fn).toHaveBeenCalledTimes(1);
    off();
  });
});
