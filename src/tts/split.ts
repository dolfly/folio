// Sentence splitting that mirrors server/internal/tts/split.go, so the client
// and the server agree on sentence boundaries. The server splits on the same
// terminators, which is why the client MUST normalize decimals and percentages
// (3.5% → 百分之三点五) before anything reaches a splitter — see preprocess.ts.

const END = new Set(['。', '！', '？', '!', '?', '；', ';', '…', '.']);

/** Break `text` into sentences, keeping each terminator on the sentence it ends. */
export function splitSentences(text: string): string[] {
  const out: string[] = [];
  let cur = '';
  const flush = () => {
    const s = cur.trim();
    if (s) out.push(s);
    cur = '';
  };
  for (const r of text) {
    cur += r;
    if (END.has(r) || r === '\n' || r === '\r') flush();
  }
  flush();
  return out;
}
