import { describe, expect, it } from 'vitest';
import { BookUI } from '@/engine/ui-book';

// DO-890 regression: the UI constructor runs applyI18n() -> syncName() ->
// syncFinder() before `new Reader(this)` (src/engine/main.js:134) has run, so
// `app.reader` is undefined at that moment. syncFinder must early-return
// instead of dereferencing it. Node tests can't boot the DOM, but they can pin
// the guard so a future edit that drops it fails here.
describe('syncFinder guards an unready reader (DO-890 boot crash)', () => {
  it('does not throw when app.reader is undefined', () => {
    const ui = { app: { reader: undefined } } as unknown as BookUI;
    expect(() => BookUI.prototype.syncFinder.call(ui)).not.toThrow();
  });

  it('does not throw when app.reader is null', () => {
    const ui = { app: { reader: null } } as unknown as BookUI;
    expect(() => BookUI.prototype.syncFinder.call(ui)).not.toThrow();
  });
});
