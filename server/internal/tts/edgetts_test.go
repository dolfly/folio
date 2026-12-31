package tts

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"
)

// runResult is one scripted outcome of the edge-tts CLI run.
type runResult struct {
	stdout []byte
	stderr string
	err    error
}

// scriptedRun replays runResults in order; the last entry repeats forever so a
// single-entry script models a persistent failure.
type scriptedRun struct {
	calls  int
	script []runResult
}

func (s *scriptedRun) run(_ context.Context, _ string, _ ...string) ([]byte, []byte, error) {
	i := s.calls
	if i >= len(s.script) {
		i = len(s.script) - 1
	}
	s.calls++
	r := s.script[i]
	return r.stdout, []byte(r.stderr), r.err
}

// newScriptedEdgeTTS builds an EdgeTTS whose CLI run is scripted and whose
// backoff is zero, so retry tests run instantly.
func newScriptedEdgeTTS(script ...runResult) (*EdgeTTS, *scriptedRun) {
	s := &scriptedRun{script: script}
	e := NewEdgeTTS("edge-tts", "zh-CN-XiaoxiaoNeural")
	e.backoff = func(int) time.Duration { return 0 }
	e.run = s.run
	return e, s
}

const (
	okMP3      = "\x49\x44\x33" // an "ID3" tag stands in for a real MP3
	stderr502  = "aiohttp.client_exceptions.ClientResponseError: 502, message='Bad Gateway', url='wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1'"
	stderr503  = "aiohttp.client_exceptions.ClientResponseError: 503, message='Service Unavailable'"
	stderr400  = "aiohttp.client_exceptions.ClientResponseError: 400, message='Bad Request'"
	stderr429  = "aiohttp.client_exceptions.ClientResponseError: 429, message='Too Many Requests'"
	stderrConn = "aiohttp.client_exceptions.ClientConnectorError: Cannot connect to host speech.platform.bing.com:443 ssl:default [Connection refused]"
	stderrTime = "asyncio.exceptions.TimeoutError"
)

func ok() runResult               { return runResult{stdout: []byte(okMP3)} }
func bad(stderr string) runResult { return runResult{stderr: stderr, err: errors.New("exit status 1")} }

func TestEdgeTTSSuccessFirstTry(t *testing.T) {
	e, s := newScriptedEdgeTTS(ok())

	audio, format, err := e.Synthesize(context.Background(), "你好。")
	if err != nil {
		t.Fatalf("Synthesize: %v", err)
	}
	if string(audio) != okMP3 {
		t.Errorf("audio = %q, want %q", audio, okMP3)
	}
	if format != "audio/mpeg" {
		t.Errorf("format = %q, want audio/mpeg", format)
	}
	if s.calls != 1 {
		t.Errorf("CLI called %d times, want 1", s.calls)
	}
}

func TestEdgeTTSRetriesThenSucceeds(t *testing.T) {
	e, s := newScriptedEdgeTTS(bad(stderr502), bad(stderr502), ok())

	audio, _, err := e.Synthesize(context.Background(), "你好。")
	if err != nil {
		t.Fatalf("Synthesize: %v", err)
	}
	if string(audio) != okMP3 {
		t.Errorf("audio = %q, want %q", audio, okMP3)
	}
	if s.calls != 3 {
		t.Errorf("CLI called %d times, want 3 (initial + 2 retries)", s.calls)
	}
}

func TestEdgeTTSExhaustsRetriesOnPersistent502(t *testing.T) {
	e, s := newScriptedEdgeTTS(bad(stderr502))

	_, _, err := e.Synthesize(context.Background(), "你好。")
	if err == nil {
		t.Fatal("Synthesize succeeded, want error")
	}
	if s.calls != maxEdgeTTSAttempts {
		t.Errorf("CLI called %d times, want %d", s.calls, maxEdgeTTSAttempts)
	}
	if !strings.Contains(err.Error(), "failed after 3 attempts") {
		t.Errorf("err = %v, want 'failed after 3 attempts'", err)
	}
}

func TestEdgeTTSRetries503AndConnectionAndTimeout(t *testing.T) {
	tests := []struct {
		name   string
		stderr string
	}{
		{"503", stderr503},
		{"connection refused", stderrConn},
		{"timeout", stderrTime},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			e, s := newScriptedEdgeTTS(bad(tt.stderr), ok())

			audio, _, err := e.Synthesize(context.Background(), "你好。")
			if err != nil {
				t.Fatalf("Synthesize: %v", err)
			}
			if string(audio) != okMP3 {
				t.Errorf("audio = %q, want %q", audio, okMP3)
			}
			if s.calls != 2 {
				t.Errorf("CLI called %d times, want 2", s.calls)
			}
		})
	}
}

func TestEdgeTTSDoesNotRetry4xx(t *testing.T) {
	tests := []struct {
		name   string
		stderr string
	}{
		{"400", stderr400},
		{"429", stderr429},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			e, s := newScriptedEdgeTTS(bad(tt.stderr))

			_, _, err := e.Synthesize(context.Background(), "你好。")
			if err == nil {
				t.Fatal("Synthesize succeeded, want error")
			}
			if s.calls != 1 {
				t.Errorf("CLI called %d times, want 1 (4xx must not be retried)", s.calls)
			}
			if strings.Contains(err.Error(), "failed after") {
				t.Errorf("err = %v, want no retry-exhaustion wrap for a 4xx", err)
			}
		})
	}
}

func TestEdgeTTSNoAudioNotRetried(t *testing.T) {
	// A zero exit with empty stdout is not transient; retrying would just
	// produce the same silence.
	e, s := newScriptedEdgeTTS(runResult{})

	_, _, err := e.Synthesize(context.Background(), "你好。")
	if err == nil {
		t.Fatal("Synthesize succeeded, want error")
	}
	if s.calls != 1 {
		t.Errorf("CLI called %d times, want 1", s.calls)
	}
	if !strings.Contains(err.Error(), "produced no audio") {
		t.Errorf("err = %v, want 'produced no audio'", err)
	}
}

func TestEdgeTTSStopsOnExpiredBudget(t *testing.T) {
	e := NewEdgeTTS("edge-tts", "zh-CN-XiaoxiaoNeural")
	e.backoff = func(int) time.Duration { return 0 }
	calls := 0
	e.run = func(ctx context.Context, bin string, args ...string) ([]byte, []byte, error) {
		calls++
		<-ctx.Done()
		return nil, nil, ctx.Err()
	}

	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()

	_, _, err := e.Synthesize(ctx, "你好。")
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("err = %v, want context.DeadlineExceeded", err)
	}
	if calls != 1 {
		t.Errorf("CLI called %d times, want 1 (no retry into an expired budget)", calls)
	}
}

func TestEdgeTTSPassesTextAsArgument(t *testing.T) {
	var gotArgs []string
	e := NewEdgeTTS("edge-tts", "zh-CN-XiaoxiaoNeural")
	e.backoff = func(int) time.Duration { return 0 }
	e.run = func(_ context.Context, bin string, args ...string) ([]byte, []byte, error) {
		if bin != "edge-tts" {
			t.Errorf("bin = %q, want edge-tts", bin)
		}
		gotArgs = args
		return []byte(okMP3), nil, nil
	}

	if _, _, err := e.Synthesize(context.Background(), "你好。"); err != nil {
		t.Fatalf("Synthesize: %v", err)
	}
	want := []string{"--voice", "zh-CN-XiaoxiaoNeural", "--text", "你好。", "--no-progress"}
	if len(gotArgs) != len(want) {
		t.Fatalf("args = %v, want %v", gotArgs, want)
	}
	for i := range want {
		if gotArgs[i] != want[i] {
			t.Errorf("args[%d] = %q, want %q", i, gotArgs[i], want[i])
		}
	}
}
