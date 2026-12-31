// The read-aloud text source. The typesetter turns every book (PDF, EPUB, TXT)
// into a PDF, and text.js extracts each page's words in the background for
// search (textstore.getText). Those per-page strings are the one uniform source
// of a book's text, so read-aloud reuses them rather than re-decoding the
// original file, and normalizes line breaks with the engine's own `plain()`.

import { plain } from '@/engine/text.js';

/** Join a book's per-page strings (textstore.getText) into one prose run. */
export function joinPages(pages: string[]): string {
  return plain(pages.join('\n'));
}
