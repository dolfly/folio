package bookkey

import (
	"strings"
	"testing"
)

// sha256HexLen is the length of a sha256 digest in hex (32 bytes → 64 chars).
const sha256HexLen = 64

func TestNewKeyShape(t *testing.T) {
	key, err := NewKey(5)
	if err != nil {
		t.Fatalf("NewKey: %v", err)
	}
	segments := strings.Split(key, "/")
	if len(segments) != 2 || segments[0] != Prefix {
		t.Fatalf("key %q is not <prefix>/<digest>", key)
	}
	digest := segments[1]
	if len(digest) != sha256HexLen {
		t.Fatalf("digest length = %d, want %d", len(digest), sha256HexLen)
	}
	if !isLowerHex(digest) {
		t.Fatalf("digest %q is not lowercase hex", digest)
	}
}

func TestNewKeyUnique(t *testing.T) {
	a, err := NewKey(1)
	if err != nil {
		t.Fatalf("NewKey: %v", err)
	}
	b, err := NewKey(1)
	if err != nil {
		t.Fatalf("NewKey: %v", err)
	}
	if a == b {
		t.Fatalf("two keys for the same user collided: %q", a)
	}
}

func TestObjectKeyDeterministic(t *testing.T) {
	// The same (user, object) pair always yields the same key — the property
	// the migration relies on to re-key legacy rows without guessing.
	objID := strings.Repeat("ab", 16)
	k1 := ObjectKey(5, objID)
	k2 := ObjectKey(5, objID)
	if k1 != k2 {
		t.Fatalf("ObjectKey not deterministic: %q vs %q", k1, k2)
	}
	// A different user yields a different key for the same object id.
	if ObjectKey(6, objID) == k1 {
		t.Fatalf("different user produced the same key %q", k1)
	}
	// The digest is not simply the object id echoed back.
	if k1 == Prefix+"/"+objID {
		t.Fatalf("key is not hashed: %q", k1)
	}
}

func TestLegacyObjectID(t *testing.T) {
	objID := strings.Repeat("cd", 16)

	if got, ok := LegacyObjectID("books/5/" + objID); !ok || got != objID {
		t.Fatalf("legacy key: got (%q,%v), want (%q,true)", got, ok, objID)
	}
	// Idempotency: keys already on the sha256 scheme are never treated as legacy.
	if _, ok := LegacyObjectID("books/" + strings.Repeat("e", 64)); ok {
		t.Fatal("sha256 key mis-read as legacy")
	}
	for _, bad := range []string{
		"books/5/short", // object id not 32 hex
		"books/5/" + strings.Repeat("cd", 16) + "G", // uppercase hex
		"books/5/nothexnothexnothexnothex1234",      // non-hex
		"books/5",                                   // missing object id
		"books/5/x/y",                               // too many segments
		"other/5/" + objID,                          // wrong prefix
		"books//" + objID,                           // empty user id
		"books/0/" + objID,                          // user id 0
	} {
		if _, ok := LegacyObjectID(bad); ok {
			t.Fatalf("LegacyObjectID(%q) = true, want false", bad)
		}
	}
}
