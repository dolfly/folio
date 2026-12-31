package tts

import (
	"context"
	"errors"
	"fmt"
	"math/rand/v2"
	"net"
	"net/http"
	"regexp"
	"strconv"
	"time"
)

// maxEdgeTTSAttempts is the total number of synthesis attempts against the
// edge-tts upstream: one initial attempt plus up to two retries. It bounds how
// long a single sentence can spend riding out a transient failure — each
// attempt is capped by defaultEdgeTTSTimeout, and the backoff waits between
// attempts are sub-second.
const maxEdgeTTSAttempts = 3

// edgeTTSRetryBase and edgeTTSRetryMax bound the exponential backoff between
// retries. The first retry waits ~200ms and the second ~400ms; the 800ms cap
// would only come into play if more retries were ever added.
const (
	edgeTTSRetryBase = 200 * time.Millisecond
	edgeTTSRetryMax  = 800 * time.Millisecond
)

// statusCoder is implemented by errors that carry an HTTP status code, so the
// retry loop can tell a transient 502/503/504 from a permanent 4xx.
type statusCoder interface {
	StatusCode() int
}

// statusError wraps an HTTP status code with a human-readable message. A 502,
// 503 or 504 is an idempotent-safe transient failure; a 4xx is not.
type statusError struct {
	code int
	msg  string
}

func (e *statusError) Error() string   { return e.msg }
func (e *statusError) StatusCode() int { return e.code }

// transientError marks an idempotent-safe upstream failure — a dropped
// connection, a timeout, or a closed-before-audio error — that the retry loop
// may safely re-issue without duplicating any side effect.
type transientError struct{ err error }

func (e *transientError) Error() string { return e.err.Error() }
func (e *transientError) Unwrap() error { return e.err }

// retryableHTTPStatus reports whether an HTTP status is an idempotent-safe
// transient failure worth retrying. 502/503/504 are upstream blips; 429 is
// deliberately excluded because retrying it correctly would need Retry-After,
// which we do not honour, and every other 4xx is the caller's fault.
func retryableHTTPStatus(code int) bool {
	switch code {
	case http.StatusBadGateway, http.StatusServiceUnavailable, http.StatusGatewayTimeout:
		return true
	default:
		return false
	}
}

// isRetryable reports whether err is worth one more attempt. It recognises the
// two transient classes — HTTP 5xx, and idempotent-safe connection/timeout
// errors — and refuses everything else, including 4xx and plain logic errors.
func isRetryable(err error) bool {
	if err == nil {
		return false
	}
	var sc statusCoder
	if errors.As(err, &sc) {
		return retryableHTTPStatus(sc.StatusCode())
	}
	var te *transientError
	if errors.As(err, &te) {
		return true
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	var ne net.Error
	if errors.As(err, &ne) {
		return ne.Timeout() || ne.Temporary()
	}
	return false
}

// defaultEdgeTTSBackoff returns the wait before the nth retry (n is 1-based).
// It doubles from 200ms and caps at 800ms, then adds up to 25% jitter so
// concurrent retries do not stampede the upstream.
func defaultEdgeTTSBackoff(retry int) time.Duration {
	if retry < 1 {
		retry = 1
	}
	d := edgeTTSRetryBase
	for i := 1; i < retry; i++ {
		d *= 2
		if d > edgeTTSRetryMax {
			d = edgeTTSRetryMax
			break
		}
	}
	jitter := time.Duration(rand.Int64N(int64(d)/4 + 1))
	d += jitter
	if d > edgeTTSRetryMax {
		d = edgeTTSRetryMax
	}
	return d
}

// retryWithBackoff runs op up to attempts times. Each failure is classified
// with isRetryable: a non-retryable error returns immediately, a retryable one
// waits backoff(n) (n is the 1-based retry index) unless ctx is already done.
// When op fails into a cancelled or expired context there is nothing left to
// try, so the error returns right away rather than sleeping.
//
// onRetry, when non-nil, is called before each wait with the attempt that just
// failed, its classified error, and the pending delay — the retry loop's one
// place to log retry count and reason without ever seeing the text.
func retryWithBackoff(ctx context.Context, attempts int, backoff func(retry int) time.Duration, onRetry func(attempt int, err error, delay time.Duration), op func() error) error {
	var lastErr error
	for attempt := 1; attempt <= attempts; attempt++ {
		lastErr = op()
		if lastErr == nil {
			return nil
		}
		if ctx.Err() != nil {
			return lastErr
		}
		if !isRetryable(lastErr) {
			return lastErr
		}
		if attempt == attempts {
			return fmt.Errorf("failed after %d attempts: %w", attempts, lastErr)
		}
		delay := backoff(attempt)
		if onRetry != nil {
			onRetry(attempt, lastErr, delay)
		}
		if delay > 0 {
			timer := time.NewTimer(delay)
			select {
			case <-ctx.Done():
				timer.Stop()
				return ctx.Err()
			case <-timer.C:
			}
		}
	}
	return fmt.Errorf("failed after %d attempts: %w", attempts, lastErr)
}

// edgeTTSServerErrorStatus matches an HTTP status code in an edge-tts
// traceback. The CLI speaks to Microsoft over WebSocket; a handshake rejection
// surfaces as "ClientResponseError: 502, message='Bad Gateway'". Parsing the
// status lets 5xx be retried while 4xx is not.
var edgeTTSServerErrorStatus = regexp.MustCompile(`\b(502|503|504|429|400|401|403|404)\b`)

// edgeTTSTransientStderr matches the fragments the CLI prints when the failure
// is a dropped connection, a timeout, or a closed-before-audio — all
// idempotent-safe to retry.
var edgeTTSTransientStderr = regexp.MustCompile(`(?i)(timeout|timed out|connection refused|connection reset|connection closed|failed to connect|cannot connect|connecterror|getaddrinfo|name or service not known|no route to host|network is unreachable|connectionclosedbeforeaudio|websocket error)`)

// httpStatusFromStderr extracts the HTTP status code an edge-tts traceback
// reports, if any.
func httpStatusFromStderr(stderr string) (int, bool) {
	m := edgeTTSServerErrorStatus.FindStringSubmatch(stderr)
	if m == nil {
		return 0, false
	}
	code, err := strconv.Atoi(m[1])
	if err != nil {
		return 0, false
	}
	return code, true
}

// classifyEdgeTTSError turns a failed CLI run into an error the retry loop can
// classify. An HTTP status code in the traceback wins (5xx retryable, 4xx
// not); otherwise a connection/timeout fragment makes it transient, and
// anything else is treated as permanent.
func classifyEdgeTTSError(runErr error, stderr string) error {
	if code, ok := httpStatusFromStderr(stderr); ok {
		return &statusError{code: code, msg: fmt.Sprintf("edge-tts upstream: http %d: %s", code, trimErr(stderr))}
	}
	if edgeTTSTransientStderr.MatchString(stderr) {
		return &transientError{err: fmt.Errorf("edge-tts: %v: %s", runErr, trimErr(stderr))}
	}
	return fmt.Errorf("edge-tts: %v: %s", runErr, trimErr(stderr))
}
