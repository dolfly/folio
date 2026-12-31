package tts

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

// voxcpmHealthPath is the health endpoint the VoxCPM service exposes. Both
// llama.cpp-omni's llama-tts-server and vLLM's server answer /health with 200
// when ready; a non-200 or an error is a health-check failure, which the chain
// turns into a degrade to edge-tts.
const voxcpmHealthPath = "/health"

// voxcpmSpeechPath is the synthesis endpoint. VoxCPM is served through
// vLLM-Omni's OpenAI-compatible audio API (DO-827): POST /v1/audio/speech.
const voxcpmSpeechPath = "/v1/audio/speech"

// defaultVoxCPMTimeout bounds one synthesis request. VoxCPM runs on a single
// self-hosted GPU and is far from real time (CPU RTF 18.2), so the timeout is
// generous; the chain still degrades on timeout rather than hanging a request.
const defaultVoxCPMTimeout = 10 * time.Minute

// voxcpmHealthTimeout bounds the pre-flight health check so a hung (but not
// refused) service degrades quickly instead of blocking a request until the
// synthesis timeout.
const voxcpmHealthTimeout = 5 * time.Second

// VoxCPM is the self-hosted primary engine. It is a thin HTTP adapter over the
// VoxCPM service: a health check plus an OpenAI-style speech request. Text is
// sent only to the operator's own VoxCPM endpoint, never to a third party.
type VoxCPM struct {
	baseURL string
	model   string
	voice   string
	client  *http.Client
}

// NewVoxCPM builds a VoxCPM engine. baseURL is the service origin (e.g.
// "http://127.0.0.1:8000"); when it is empty the engine reports itself
// unavailable, which the chain reads as "always degrade to edge-tts" — this
// keeps a default deployment functional with edge-tts as the only path.
func NewVoxCPM(baseURL, model, voice string) *VoxCPM {
	return &VoxCPM{
		baseURL: strings.TrimRight(baseURL, "/"),
		model:   model,
		voice:   voice,
		client:  &http.Client{Timeout: defaultVoxCPMTimeout},
	}
}

// Name implements Engine.
func (v *VoxCPM) Name() string { return string(SourceVoxCPM) }

// Synthesize implements Engine. It first asks the service for a health check;
// an unhealthy or unreachable service is an immediate error. It then posts a
// speech request and returns the audio bytes (or the service's error body).
func (v *VoxCPM) Synthesize(ctx context.Context, text string) ([]byte, string, error) {
	if v.baseURL == "" {
		return nil, "", fmt.Errorf("voxcpm is not configured (FOLIO_VOXCPM_URL is empty)")
	}
	if err := v.health(ctx); err != nil {
		return nil, "", err
	}

	payload, err := json.Marshal(map[string]string{
		"model": v.model,
		"input": text,
		"voice": v.voice,
	})
	if err != nil {
		return nil, "", err
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, v.baseURL+voxcpmSpeechPath, bytes.NewReader(payload))
	if err != nil {
		return nil, "", err
	}
	req.Header.Set("Content-Type", "application/json")

	resp, err := v.client.Do(req)
	if err != nil {
		return nil, "", fmt.Errorf("voxcpm synthesis request: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
		return nil, "", fmt.Errorf("voxcpm synthesis: http %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}

	audio, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, "", fmt.Errorf("voxcpm synthesis read: %w", err)
	}
	if len(audio) == 0 {
		return nil, "", fmt.Errorf("voxcpm synthesis: empty audio")
	}
	return audio, formatFromContentType(resp.Header.Get("Content-Type")), nil
}

// health performs a pre-flight health check so a dead service degrades before
// a (possibly long) synthesis attempt is even made.
func (v *VoxCPM) health(ctx context.Context) error {
	hctx, cancel := context.WithTimeout(ctx, voxcpmHealthTimeout)
	defer cancel()

	req, err := http.NewRequestWithContext(hctx, http.MethodGet, v.baseURL+voxcpmHealthPath, nil)
	if err != nil {
		return err
	}
	resp, err := v.client.Do(req)
	if err != nil {
		return fmt.Errorf("voxcpm health check: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("voxcpm health check: http %d", resp.StatusCode)
	}
	return nil
}

// formatFromContentType maps an upstream Content-Type header to an audio MIME
// type, defaulting to mp3 (vLLM-Omni's audio speech default).
func formatFromContentType(ct string) string {
	switch {
	case strings.Contains(ct, "audio/wav"), strings.Contains(ct, "audio/x-wav"):
		return "audio/wav"
	case strings.Contains(ct, "audio/mpeg"):
		return "audio/mpeg"
	default:
		return "audio/mpeg"
	}
}
