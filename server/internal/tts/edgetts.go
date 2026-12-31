package tts

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log"
	"os/exec"
	"strings"
	"time"
)

// defaultEdgeTTSTimeout bounds one edge-tts synthesis. edge-tts is near real
// time, so a short timeout is enough and keeps the synchronous tier snappy.
// The whole retry loop (initial attempt + up to two retries) shares this one
// budget, so retrying never stretches a request far beyond the single-attempt
// timeout — the sub-second backoff waits are the only extra cost.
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

	// run is the command runner (injectable for tests); backoff computes the
	// wait before each retry (injectable so tests run instantly).
	run     func(ctx context.Context, bin string, args ...string) (stdout, stderr []byte, err error)
	backoff func(retry int) time.Duration
}

// NewEdgeTTS builds an EdgeTTS engine. bin is the `edge-tts` executable (a
// bare name resolves through PATH), voice is an edge-tts voice name such as
// "zh-CN-XiaoxiaoNeural".
func NewEdgeTTS(bin, voice string) *EdgeTTS {
	return &EdgeTTS{bin: bin, voice: voice, run: runEdgeTTS, backoff: defaultEdgeTTSBackoff}
}

// Name implements Engine.
func (e *EdgeTTS) Name() string { return string(SourceEdgeTTS) }

// Synthesize implements Engine. It runs `edge-tts` with the text as an
// argument and captures the MP3 written to stdout (edge-tts writes media to
// stdout unless --write-media points it at a file).
//
// It retries the upstream a limited number of times (maxEdgeTTSAttempts total)
// on idempotent-safe transient failures — connection errors, timeouts, and
// 502/503/504 — with exponential backoff, and does not retry 4xx. Because the
// CLI is a stateless synthesis call, a retry never duplicates audio: a failed
// attempt produced nothing, and exactly one attempt's output is returned.
func (e *EdgeTTS) Synthesize(ctx context.Context, text string) ([]byte, string, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultEdgeTTSTimeout)
	defer cancel()

	args := []string{"--voice", e.voice, "--text", text, "--no-progress"}
	var audio []byte

	err := retryWithBackoff(ctx, maxEdgeTTSAttempts, e.backoff, func(attempt int, err error, delay time.Duration) {
		log.Printf("edge-tts: attempt %d/%d failed (%v); retrying in %s", attempt, maxEdgeTTSAttempts, err, delay)
	}, func() error {
		stdout, stderr, runErr := e.run(ctx, e.bin, args...)
		if runErr != nil {
			if ctxErr := ctx.Err(); ctxErr != nil {
				return ctxErr
			}
			return classifyEdgeTTSError(runErr, string(stderr))
		}
		if len(stdout) == 0 {
			return errors.New("edge-tts produced no audio")
		}
		audio = stdout
		return nil
	})
	if err != nil {
		return nil, "", fmt.Errorf("edge-tts: %w", err)
	}
	return audio, "audio/mpeg", nil
}

// runEdgeTTS shells out to the edge-tts CLI, returning stdout (the MP3) and
// stderr (diagnostics) separately so the retry loop can classify the failure.
func runEdgeTTS(ctx context.Context, bin string, args ...string) ([]byte, []byte, error) {
	cmd := exec.CommandContext(ctx, bin, args...)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	return stdout.Bytes(), stderr.Bytes(), err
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
