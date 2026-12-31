package tts

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestRetryableHTTPStatus(t *testing.T) {
	tests := []struct {
		code int
		want bool
	}{
		{http.StatusBadGateway, true},
		{http.StatusServiceUnavailable, true},
		{http.StatusGatewayTimeout, true},
		{http.StatusBadRequest, false},
		{http.StatusUnauthorized, false},
		{http.StatusForbidden, false},
		{http.StatusNotFound, false},
		{http.StatusTooManyRequests, false},
		{http.StatusInternalServerError, false},
		{http.StatusOK, false},
	}
	for _, tt := range tests {
		if got := retryableHTTPStatus(tt.code); got != tt.want {
			t.Errorf("retryableHTTPStatus(%d) = %v, want %v", tt.code, got, tt.want)
		}
	}
}

// timeoutNetError is a net.Error that reports itself as a timeout.
type timeoutNetError struct{ error }

func (e timeoutNetError) Timeout() bool   { return true }
func (e timeoutNetError) Temporary() bool { return false }

func TestIsRetryable(t *testing.T) {
	tests := []struct {
		name string
		err  error
		want bool
	}{
		{"nil", nil, false},
		{"502", &statusError{code: 502}, true},
		{"503", &statusError{code: 503}, true},
		{"504", &statusError{code: 504}, true},
		{"400", &statusError{code: 400}, false},
		{"401", &statusError{code: 401}, false},
		{"429", &statusError{code: 429}, false},
		{"transient", &transientError{err: errors.New("boom")}, true},
		{"deadline", context.DeadlineExceeded, true},
		{"cancelled", context.Canceled, false},
		{"net timeout", timeoutNetError{errors.New("io timeout")}, true},
		{"plain", errors.New("some logic error"), false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := isRetryable(tt.err); got != tt.want {
				t.Errorf("isRetryable(%v) = %v, want %v", tt.err, got, tt.want)
			}
		})
	}
}

// getStatus issues an HTTP GET and turns any non-200 response into a
// statusError, so the generic retry loop can be exercised against a real
// httptest upstream — the exact 502/503/504 vs 4xx boundary the edge-tts
// retry policy depends on.
func getStatus(client *http.Client, url string) error {
	resp, err := client.Get(url)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return &statusError{code: resp.StatusCode, msg: fmt.Sprintf("http %d", resp.StatusCode)}
	}
	return nil
}

func TestRetryWithBackoffRecoversAfter5xx(t *testing.T) {
	var upstreamCalls int
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamCalls++
		if upstreamCalls < 3 {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	client := srv.Client()
	attempts := 0
	err := retryWithBackoff(context.Background(), maxEdgeTTSAttempts, func(int) time.Duration { return 0 }, nil, func() error {
		attempts++
		return getStatus(client, srv.URL)
	})
	if err != nil {
		t.Fatalf("retryWithBackoff: %v", err)
	}
	if upstreamCalls != 3 {
		t.Errorf("upstream called %d times, want 3", upstreamCalls)
	}
	if attempts != 3 {
		t.Errorf("op called %d times, want 3", attempts)
	}
}

func TestRetryWithBackoffExhaustsOnPersistent5xx(t *testing.T) {
	var upstreamCalls int
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamCalls++
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer srv.Close()

	client := srv.Client()
	attempts := 0
	err := retryWithBackoff(context.Background(), maxEdgeTTSAttempts, func(int) time.Duration { return 0 }, nil, func() error {
		attempts++
		return getStatus(client, srv.URL)
	})
	if err == nil {
		t.Fatal("retryWithBackoff succeeded, want error")
	}
	var sc statusCoder
	if !errors.As(err, &sc) || !retryableHTTPStatus(sc.StatusCode()) {
		t.Fatalf("err = %v, want a retryable HTTP status error", err)
	}
	if upstreamCalls != maxEdgeTTSAttempts {
		t.Errorf("upstream called %d times, want %d", upstreamCalls, maxEdgeTTSAttempts)
	}
	if attempts != maxEdgeTTSAttempts {
		t.Errorf("op called %d times, want %d", attempts, maxEdgeTTSAttempts)
	}
}

func TestRetryWithBackoffDoesNotRetry4xx(t *testing.T) {
	var upstreamCalls int
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamCalls++
		w.WriteHeader(http.StatusTooManyRequests)
	}))
	defer srv.Close()

	client := srv.Client()
	attempts := 0
	err := retryWithBackoff(context.Background(), maxEdgeTTSAttempts, func(int) time.Duration { return 0 }, nil, func() error {
		attempts++
		return getStatus(client, srv.URL)
	})
	if err == nil {
		t.Fatal("retryWithBackoff succeeded, want error")
	}
	if upstreamCalls != 1 {
		t.Errorf("upstream called %d times, want 1 (4xx must not be retried)", upstreamCalls)
	}
	if attempts != 1 {
		t.Errorf("op called %d times, want 1", attempts)
	}
}

func TestRetryWithBackoffCancelsDuringBackoff(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	attempts := 0
	err := retryWithBackoff(ctx, maxEdgeTTSAttempts, func(int) time.Duration { return time.Hour }, func(int, error, time.Duration) {
		cancel()
	}, func() error {
		attempts++
		return &transientError{err: errors.New("boom")}
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v, want context.Canceled", err)
	}
	if attempts != 1 {
		t.Errorf("op called %d times, want 1", attempts)
	}
}

func TestRetryWithBackoffStopsWhenBudgetExpires(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()

	attempts := 0
	err := retryWithBackoff(ctx, maxEdgeTTSAttempts, func(int) time.Duration { return time.Hour }, nil, func() error {
		attempts++
		<-ctx.Done()
		return ctx.Err()
	})
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("err = %v, want context.DeadlineExceeded", err)
	}
	if attempts != 1 {
		t.Errorf("op called %d times, want 1 (no retry into an expired budget)", attempts)
	}
}

func TestDefaultEdgeTTSBackoffBounds(t *testing.T) {
	// Doubling 200ms→400ms, capped at 800ms, plus up to 25% jitter.
	tests := []struct {
		retry int
		min   time.Duration
		max   time.Duration
	}{
		{1, 200 * time.Millisecond, 250 * time.Millisecond},
		{2, 400 * time.Millisecond, 500 * time.Millisecond},
		{3, 800 * time.Millisecond, 800 * time.Millisecond},
		{4, 800 * time.Millisecond, 800 * time.Millisecond},
	}
	for _, tt := range tests {
		for i := 0; i < 50; i++ {
			d := defaultEdgeTTSBackoff(tt.retry)
			if d < tt.min || d > tt.max {
				t.Fatalf("backoff(%d) = %s, want within [%s, %s]", tt.retry, d, tt.min, tt.max)
			}
		}
	}
}

// errStatus is unused; statusError is asserted through statusCoder above.
var _ net.Error = timeoutNetError{}
