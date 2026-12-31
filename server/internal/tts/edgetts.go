package tts

import (
	"bytes"
	"context"
	"fmt"
	"os/exec"
	"strings"
	"time"
)

// defaultEdgeTTSTimeout bounds one edge-tts synthesis. edge-tts is near real
// time, so a short timeout is enough and keeps the synchronous tier snappy.
const defaultEdgeTTSTimeout = 30 * time.Second

// EdgeTTS synthesizes audio by shelling out to the `edge-tts` CLI, which
// speaks to Microsoft's Edge TTS service. It is the fallback for the async
// tier and the only engine of the synchronous tier.
//
// The red line is respected structurally: text is passed as a single transient
// argument (never written to disk), the MP3 is read from the process's stdout
// straight into memory, and the chain feeds it one sentence at a time. The
// process never writes a log this server controls, so nothing the user reads
// becomes a third-party-checkable persistent record.
type EdgeTTS struct {
	bin   string
	voice string
}

// NewEdgeTTS builds an EdgeTTS engine. bin is the `edge-tts` executable (a
// bare name resolves through PATH), voice is an edge-tts voice name such as
// "zh-CN-XiaoxiaoNeural".
func NewEdgeTTS(bin, voice string) *EdgeTTS {
	return &EdgeTTS{bin: bin, voice: voice}
}

// Name implements Engine.
func (e *EdgeTTS) Name() string { return string(SourceEdgeTTS) }

// Synthesize implements Engine. It runs `edge-tts` with the text as an
// argument and captures the MP3 written to stdout (edge-tts writes media to
// stdout unless --write-media points it at a file).
func (e *EdgeTTS) Synthesize(ctx context.Context, text string) ([]byte, string, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultEdgeTTSTimeout)
	defer cancel()

	cmd := exec.CommandContext(ctx, e.bin,
		"--voice", e.voice,
		"--text", text,
		"--no-progress",
	)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr

	if err := cmd.Run(); err != nil {
		return nil, "", fmt.Errorf("edge-tts: %v: %s", err, trimErr(stderr.String()))
	}
	if stdout.Len() == 0 {
		return nil, "", fmt.Errorf("edge-tts produced no audio")
	}
	return stdout.Bytes(), "audio/mpeg", nil
}

// trimErr keeps a short, single-line error fragment for the response log
// without echoing the sentence the caller asked to synthesise.
func trimErr(s string) string {
	const max = 200
	s = strings.TrimSpace(s)
	if len(s) > max {
		s = s[:max] + "…"
	}
	return s
}
