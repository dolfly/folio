// Package tts implements the folio cloud TTS endpoint's synthesis engines and
// the fixed degradation chain between them: VoxCPM (self-hosted batch) is the
// primary for asynchronous long-text synthesis, edge-tts (Microsoft, external)
// is the fallback, and for the synchronous short-sentence tier edge-tts is the
// only engine that can deliver near-real-time audio.
//
// The package never logs the text it synthesizes and sends edge-tts one
// sentence at a time (the API layer splits long text), so nothing the user
// reads leaves the server as a third-party-checkable persistent log.
package tts

import (
	"context"
	"errors"
)

// Source names the engine that produced a piece of audio. It is what the API
// returns so the frontend can show "本次为云端兜底" when a fallback was used.
type Source string

const (
	// SourceVoxCPM is the self-hosted VoxCPM engine (own compute, no text
	// leaves the machine).
	SourceVoxCPM Source = "voxcpm"
	// SourceEdgeTTS is Microsoft's edge-tts service (text leaves the machine,
	// gated behind the user's explicit cloud-fallback switch).
	SourceEdgeTTS Source = "edge-tts"
)

// ErrFallbackDisabled is returned when the primary engine failed but the
// edge-tts fallback is not enabled (the user has not switched on "云端兜底"),
// so there is nothing left to try. It is a loud, typed error, never a silent
// success.
var ErrFallbackDisabled = errors.New("cloud fallback is disabled")

// Engine synthesizes a single sentence of text into audio. Implementations
// must be safe for concurrent use.
type Engine interface {
	// Name returns a stable engine identifier for responses and logs.
	Name() string
	// Synthesize returns the audio bytes and their MIME type (e.g.
	// "audio/mpeg" or "audio/wav"). A non-nil error means this engine could
	// not produce audio for any reason — an unhealthy upstream, a timeout, an
	// out-of-memory rejection, or a malformed response — which the chain
	// treats as a degrade trigger.
	Synthesize(ctx context.Context, text string) (audio []byte, format string, err error)
}

// Result carries synthesized audio plus its provenance so callers can report
// which engine produced it and whether a fallback was used.
type Result struct {
	// Audio is the raw synthesized audio bytes.
	Audio []byte
	// Format is the audio MIME type (e.g. "audio/mpeg").
	Format string
	// Source names the engine that produced the audio.
	Source Source
	// Degraded is true when the primary engine failed and a fallback engine
	// produced the audio instead.
	Degraded bool
}
