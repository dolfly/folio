package tts

import (
	"context"
	"fmt"
)

// maxSyncAttempts bounds how many times the synchronous tier retries
// edge-tts for a single short sentence. The synchronous tier is for real-time
// feedback, so it must fail fast: two attempts is enough to ride out a single
// transient error without turning a short request into a long one.
const maxSyncAttempts = 2

// Chain runs synthesis with a fixed degradation order. It is the state
// machine behind the two endpoints:
//
//	synchronous (short sentence) → edge-tts, limited retries (VoxCPM is far
//	                               too slow for real time: CPU RTF 18.2).
//	asynchronous (long text)      → VoxCPM primary, edge-tts fallback.
//
// Both paths honour the caller's allowFallback switch: edge-tts sends the text
// to Microsoft, so it is only ever used when the user has explicitly enabled
// "云端兜底".
type Chain struct {
	voxcpm  Engine
	edgeTTS Engine
}

// NewChain builds a Chain. Both engines must be non-nil; a VoxCPM engine with
// no configured endpoint still returns an error from Synthesize, which the
// chain reads as "degrade to edge-tts".
func NewChain(voxcpm, edgeTTS Engine) *Chain {
	return &Chain{voxcpm: voxcpm, edgeTTS: edgeTTS}
}

// SynthesizeSync synthesizes one short sentence for the synchronous tier. It
// uses edge-tts directly (VoxCPM is not fast enough for real time) and retries
// a limited number of times on transient failures.
//
// It returns ErrFallbackDisabled when allowFallback is false: without the
// user's explicit cloud-fallback consent there is nothing to send to
// Microsoft, and the caller must surface that instead of failing silently.
func (c *Chain) SynthesizeSync(ctx context.Context, text string, allowFallback bool) (Result, error) {
	if !allowFallback {
		return Result{}, ErrFallbackDisabled
	}

	var lastErr error
	for attempt := 1; attempt <= maxSyncAttempts; attempt++ {
		audio, format, err := c.edgeTTS.Synthesize(ctx, text)
		if err == nil {
			return Result{Audio: audio, Format: format, Source: SourceEdgeTTS, Degraded: false}, nil
		}
		lastErr = err
	}
	return Result{}, fmt.Errorf("edge-tts synthesis failed after %d attempts: %w", maxSyncAttempts, lastErr)
}

// SynthesizeAsync synthesizes one sentence for the asynchronous tier. It tries
// VoxCPM first and, on any failure (health check, timeout, OOM, or a bad
// response), degrades to edge-tts. The returned Result.Degraded records whether
// a fallback was used so the frontend can mark the audio's provenance.
//
// When VoxCPM fails and allowFallback is false, it returns ErrFallbackDisabled:
// the request could not be served by the primary and the user has not
// authorised the external fallback, so it must fail loudly.
func (c *Chain) SynthesizeAsync(ctx context.Context, text string, allowFallback bool) (Result, error) {
	audio, format, err := c.voxcpm.Synthesize(ctx, text)
	if err == nil {
		return Result{Audio: audio, Format: format, Source: SourceVoxCPM, Degraded: false}, nil
	}
	primaryErr := err

	if !allowFallback {
		return Result{}, ErrFallbackDisabled
	}

	audio, format, err = c.edgeTTS.Synthesize(ctx, text)
	if err != nil {
		return Result{}, fmt.Errorf("voxcpm failed (%v) and edge-tts fallback failed: %w", primaryErr, err)
	}
	return Result{Audio: audio, Format: format, Source: SourceEdgeTTS, Degraded: true}, nil
}
