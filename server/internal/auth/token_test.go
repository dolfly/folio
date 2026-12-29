package auth

import (
	"strings"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

const testSecret = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

func TestIssueAndParseRoundTrip(t *testing.T) {
	tm := NewTokenManager(testSecret, time.Hour)
	token, err := tm.Issue(42, "alice")
	if err != nil {
		t.Fatalf("Issue: %v", err)
	}

	claims, err := tm.Parse(token)
	if err != nil {
		t.Fatalf("Parse: %v", err)
	}
	if claims.UserID != 42 {
		t.Errorf("UserID = %d, want 42", claims.UserID)
	}
	if claims.Username != "alice" {
		t.Errorf("Username = %q, want alice", claims.Username)
	}
	if claims.ExpiresAt == nil {
		t.Error("ExpiresAt not set")
	}
}

func TestParseRejectsWrongSecret(t *testing.T) {
	issue := NewTokenManager(testSecret, time.Hour)
	token, err := issue.Issue(1, "alice")
	if err != nil {
		t.Fatalf("Issue: %v", err)
	}

	verify := NewTokenManager(strings.Repeat("x", 64), time.Hour)
	if _, err := verify.Parse(token); err != ErrInvalidToken {
		t.Errorf("Parse with wrong secret = %v, want ErrInvalidToken", err)
	}
}

func TestParseRejectsExpired(t *testing.T) {
	tm := NewTokenManager(testSecret, -time.Minute) // already expired
	token, err := tm.Issue(1, "alice")
	if err != nil {
		t.Fatalf("Issue: %v", err)
	}
	if _, err := tm.Parse(token); err != ErrInvalidToken {
		t.Errorf("Parse expired token = %v, want ErrInvalidToken", err)
	}
}

func TestParseRejectsTampered(t *testing.T) {
	tm := NewTokenManager(testSecret, time.Hour)
	token, err := tm.Issue(1, "alice")
	if err != nil {
		t.Fatalf("Issue: %v", err)
	}

	// Tamper the payload segment, not the signature. Flipping a payload
	// character always changes the bytes that were signed, so verification
	// must fail deterministically. (Tampering the signature's final base64url
	// char can be a no-op: its low two bits are padding, so the decoded bytes
	// sometimes don't change — the old test was flaky for exactly that reason.)
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		t.Fatalf("token has %d segments, want 3", len(parts))
	}
	payload := []byte(parts[1])
	if len(payload) == 0 {
		t.Fatal("token payload segment is empty")
	}
	if payload[0] == 'A' {
		payload[0] = 'B'
	} else {
		payload[0] = 'A'
	}
	parts[1] = string(payload)
	tampered := strings.Join(parts, ".")

	if _, err := tm.Parse(tampered); err != ErrInvalidToken {
		t.Errorf("Parse tampered token = %v, want ErrInvalidToken", err)
	}
}

func TestParseRejectsNonHMAC(t *testing.T) {
	// A token signed with the "none" method (no signature) must be rejected,
	// even though the payload is well-formed.
	claims := Claims{
		UserID:   7,
		Username: "mallory",
		RegisteredClaims: jwt.RegisteredClaims{
			Subject:   "7",
			ExpiresAt: jwt.NewNumericDate(time.Now().Add(time.Hour)),
		},
	}
	unsigned := jwt.NewWithClaims(jwt.SigningMethodNone, claims)
	raw, err := unsigned.SignedString(jwt.UnsafeAllowNoneSignatureType)
	if err != nil {
		t.Fatalf("build none-method token: %v", err)
	}

	tm := NewTokenManager(testSecret, time.Hour)
	if _, err := tm.Parse(raw); err != ErrInvalidToken {
		t.Errorf("Parse none-method token = %v, want ErrInvalidToken", err)
	}
}

func TestParseRejectsGarbage(t *testing.T) {
	tm := NewTokenManager(testSecret, time.Hour)
	if _, err := tm.Parse("not.a.jwt"); err != ErrInvalidToken {
		t.Errorf("Parse garbage = %v, want ErrInvalidToken", err)
	}
	if _, err := tm.Parse(""); err != ErrInvalidToken {
		t.Errorf("Parse empty = %v, want ErrInvalidToken", err)
	}
}
