package auth

import (
	"strings"
	"testing"
)

func TestHashAndCheckPassword(t *testing.T) {
	hash, err := HashPassword("correct horse battery staple")
	if err != nil {
		t.Fatalf("HashPassword: %v", err)
	}
	if hash == "" || hash == "correct horse battery staple" {
		t.Fatalf("hash is not a derived value: %q", hash)
	}
	if !strings.HasPrefix(hash, "$2") {
		t.Fatalf("expected bcrypt hash, got %q", hash)
	}

	if !CheckPassword(hash, "correct horse battery staple") {
		t.Error("CheckPassword returned false for the correct password")
	}
	if CheckPassword(hash, "wrong password") {
		t.Error("CheckPassword returned true for the wrong password")
	}
}

func TestHashPasswordIsSalted(t *testing.T) {
	// Two hashes of the same password must differ (random salt).
	a, err := HashPassword("s3cret-password")
	if err != nil {
		t.Fatalf("HashPassword: %v", err)
	}
	b, err := HashPassword("s3cret-password")
	if err != nil {
		t.Fatalf("HashPassword: %v", err)
	}
	if a == b {
		t.Error("expected distinct salts to produce distinct hashes")
	}
}

func TestCheckPasswordMalformedHash(t *testing.T) {
	// A corrupt or empty hash must never match, and must not panic.
	if CheckPassword("", "anything") {
		t.Error("empty hash matched")
	}
	if CheckPassword("not-a-bcrypt-hash", "anything") {
		t.Error("malformed hash matched")
	}
}
