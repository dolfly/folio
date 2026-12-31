package tts

import (
	"strings"
	"unicode/utf8"
)

// SplitSentences breaks text into sentences for per-sentence synthesis. The
// external fallback (edge-tts) must be fed one sentence at a time — never a
// whole chapter — and per-sentence synthesis is also what lets the frontend
// mark each sentence's provenance (which engine produced it).
//
// It splits on sentence-ending punctuation and newlines, keeps the delimiter
// attached to the sentence it ends, and drops runs of whitespace so a stray
// blank line does not become an empty synthesis request. English periods
// inside common abbreviations (e.g. "Mr.") are not specially handled; the
// folio reader sends already-normalised text (DO-849).
func SplitSentences(text string) []string {
	// unicode.IsSpace-style split but only on real breaks, not inside a rune.
	var sentences []string
	var cur strings.Builder

	flush := func() {
		s := strings.TrimSpace(cur.String())
		if s != "" {
			sentences = append(sentences, s)
		}
		cur.Reset()
	}
	for i := 0; i < len(text); {
		r, size := utf8.DecodeRuneInString(text[i:])
		i += size

		cur.WriteRune(r)
		if isSentenceEnd(r) {
			flush()
			continue
		}
		if r == '\n' || r == '\r' {
			flush()
		}
	}
	flush()

	return sentences
}

// isSentenceEnd reports whether r is a full-width or ASCII sentence terminator
// that reliably ends a Mandarin/English sentence.
func isSentenceEnd(r rune) bool {
	switch r {
	case '。', '！', '？', '!', '?', '；', ';', '…', '.':
		return true
	default:
		return false
	}
}
