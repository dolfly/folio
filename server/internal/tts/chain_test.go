package tts

import (
	"context"
	"errors"
	"testing"
)

// fakeEngine is a scriptable Engine for testing the degradation chain without
// touching a real VoxCPM service or the network.
type fakeEngine struct {
	name      string
	audio     []byte
	format    string
	err       error
	syntheses int
}

func (f *fakeEngine) Name() string { return f.name }

func (f *fakeEngine) Synthesize(_ context.Context, _ string) ([]byte, string, error) {
	f.syntheses++
	if f.err != nil {
		return nil, "", f.err
	}
	return f.audio, f.format, nil
}

func voxcpmOK() *fakeEngine {
	return &fakeEngine{name: "voxcpm", audio: []byte("vox-audio"), format: "audio/wav"}
}

func edgeOK() *fakeEngine {
	return &fakeEngine{name: "edge-tts", audio: []byte("edge-audio"), format: "audio/mpeg"}
}

func TestSynthesizeAsyncPrimarySucceeds(t *testing.T) {
	v := voxcpmOK()
	e := edgeOK()
	chain := NewChain(v, e)

	res, err := chain.SynthesizeAsync(context.Background(), "你好。", true)
	if err != nil {
		t.Fatalf("SynthesizeAsync: %v", err)
	}
	if res.Source != SourceVoxCPM {
		t.Errorf("Source = %q, want voxcpm", res.Source)
	}
	if res.Degraded {
		t.Errorf("Degraded = true, want false")
	}
	if string(res.Audio) != "vox-audio" {
		t.Errorf("Audio = %q, want vox-audio", res.Audio)
	}
	if e.syntheses != 0 {
		t.Errorf("edge-tts was called %d times, want 0 (no fallback)", e.syntheses)
	}
}

func TestSynthesizeAsyncDegradesToEdgeTTS(t *testing.T) {
	v := voxcpmOK()
	v.err = errors.New("health check failed")
	e := edgeOK()
	chain := NewChain(v, e)

	res, err := chain.SynthesizeAsync(context.Background(), "你好。", true)
	if err != nil {
		t.Fatalf("SynthesizeAsync: %v", err)
	}
	if res.Source != SourceEdgeTTS {
		t.Errorf("Source = %q, want edge-tts", res.Source)
	}
	if !res.Degraded {
		t.Errorf("Degraded = false, want true")
	}
	if string(res.Audio) != "edge-audio" {
		t.Errorf("Audio = %q, want edge-audio", res.Audio)
	}
	if e.syntheses != 1 {
		t.Errorf("edge-tts was called %d times, want 1", e.syntheses)
	}
}

func TestSynthesizeAsyncVoxcpmDownFallbackDisabled(t *testing.T) {
	v := voxcpmOK()
	v.err = errors.New("oom")
	e := edgeOK()
	chain := NewChain(v, e)

	_, err := chain.SynthesizeAsync(context.Background(), "你好。", false)
	if !errors.Is(err, ErrFallbackDisabled) {
		t.Fatalf("err = %v, want ErrFallbackDisabled", err)
	}
	if e.syntheses != 0 {
		t.Errorf("edge-tts was called %d times, want 0 (fallback disabled)", e.syntheses)
	}
}

func TestSynthesizeAsyncBothFail(t *testing.T) {
	v := voxcpmOK()
	v.err = errors.New("timeout")
	e := edgeOK()
	e.err = errors.New("edge unavailable")
	chain := NewChain(v, e)

	_, err := chain.SynthesizeAsync(context.Background(), "你好。", true)
	if err == nil {
		t.Fatal("SynthesizeAsync succeeded, want error")
	}
	if e.syntheses != 1 {
		t.Errorf("edge-tts was called %d times, want 1", e.syntheses)
	}
}

func TestSynthesizeSyncUsesEdgeTTS(t *testing.T) {
	e := edgeOK()
	chain := NewChain(voxcpmOK(), e)

	res, err := chain.SynthesizeSync(context.Background(), "你好。", true)
	if err != nil {
		t.Fatalf("SynthesizeSync: %v", err)
	}
	if res.Source != SourceEdgeTTS {
		t.Errorf("Source = %q, want edge-tts", res.Source)
	}
	if res.Degraded {
		t.Errorf("Degraded = true, want false (edge-tts is the sync primary)")
	}
	if string(res.Audio) != "edge-audio" {
		t.Errorf("Audio = %q, want edge-audio", res.Audio)
	}
}

// sequencedEngine returns a scripted list of errors, one per call, then keeps
// succeeding.
type sequencedEngine struct {
	name   string
	audio  []byte
	format string
	errs   []error
	calls  int
}

func (s *sequencedEngine) Name() string { return s.name }

func (s *sequencedEngine) Synthesize(_ context.Context, _ string) ([]byte, string, error) {
	var err error
	if s.calls < len(s.errs) {
		err = s.errs[s.calls]
	}
	s.calls++
	if err != nil {
		return nil, "", err
	}
	return s.audio, s.format, nil
}

func TestSynthesizeSyncRetries(t *testing.T) {
	e := &sequencedEngine{
		name:   "edge-tts",
		audio:  []byte("edge-audio"),
		format: "audio/mpeg",
		errs:   []error{errors.New("transient"), nil},
	}
	chain := NewChain(voxcpmOK(), e)

	res, err := chain.SynthesizeSync(context.Background(), "你好。", true)
	if err != nil {
		t.Fatalf("SynthesizeSync: %v", err)
	}
	if string(res.Audio) != "edge-audio" {
		t.Errorf("Audio = %q, want edge-audio", res.Audio)
	}
	if e.calls != 2 {
		t.Errorf("edge-tts called %d times, want 2", e.calls)
	}
}

func TestSynthesizeSyncExhaustsRetries(t *testing.T) {
	e := &sequencedEngine{
		name:   "edge-tts",
		audio:  []byte("edge-audio"),
		format: "audio/mpeg",
		errs:   []error{errors.New("transient"), errors.New("still down")},
	}
	chain := NewChain(voxcpmOK(), e)

	_, err := chain.SynthesizeSync(context.Background(), "你好。", true)
	if err == nil {
		t.Fatal("SynthesizeSync succeeded, want error")
	}
	if e.calls != maxSyncAttempts {
		t.Errorf("edge-tts called %d times, want %d", e.calls, maxSyncAttempts)
	}
}

func TestSynthesizeSyncFallbackDisabled(t *testing.T) {
	e := edgeOK()
	chain := NewChain(voxcpmOK(), e)

	_, err := chain.SynthesizeSync(context.Background(), "你好。", false)
	if !errors.Is(err, ErrFallbackDisabled) {
		t.Fatalf("err = %v, want ErrFallbackDisabled", err)
	}
	if e.syntheses != 0 {
		t.Errorf("edge-tts called %d times, want 0", e.syntheses)
	}
}
