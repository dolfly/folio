import { describe, expect, it } from 'vitest';
import { splitSentences } from '@/tts/split';

// Mirrors server/internal/tts/split_test.go so the client and server stay in step.
describe('splitSentences', () => {
  it('splits three Chinese sentences', () => {
    expect(splitSentences('第一句。第二句！第三句？')).toEqual(['第一句。', '第二句！', '第三句？']);
  });

  it('splits on newlines and drops blank lines', () => {
    expect(splitSentences('第一句。\n\n\n第二句。')).toEqual(['第一句。', '第二句。']);
  });

  it('splits English on punctuation', () => {
    expect(splitSentences('Hello world. How are you? Fine!')).toEqual(['Hello world.', 'How are you?', 'Fine!']);
  });

  it('keeps the delimiter with its sentence', () => {
    expect(splitSentences('一；二；三')).toEqual(['一；', '二；', '三']);
  });

  it('handles empty and whitespace-only input', () => {
    expect(splitSentences('')).toEqual([]);
    expect(splitSentences('   \n\t  ')).toEqual([]);
  });

  it('keeps a sentence with no trailing delimiter', () => {
    expect(splitSentences('没有结尾标点')).toEqual(['没有结尾标点']);
  });
});
