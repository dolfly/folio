// Package bookkey derives the bucket-relative S3 object keys books are stored
// under. The key is a sha256 of the book's owner and an unguessable object id,
// so the storage path never exposes the sequential book id (or the user id) and
// is cryptographically bound to both the book and its owner.
package bookkey

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"strconv"
	"strings"
)

// Prefix is the bucket-relative directory books live in.
const Prefix = "books"

// NewKey mints a fresh object id and returns the object key for a book owned by
// userID. It is the only entry point for new uploads.
func NewKey(userID int64) (string, error) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	return ObjectKey(userID, hex.EncodeToString(b[:])), nil
}

// ObjectKey derives the object key from a book's unguessable object id and its
// owner: `books/<sha256(userID:objectID)>` (64 hex chars). It is deterministic
// for a given (user, object) pair, which is what lets legacy rows be re-keyed
// without guessing.
func ObjectKey(userID int64, objectID string) string {
	sum := sha256.Sum256([]byte(strconv.FormatInt(userID, 10) + ":" + objectID))
	return Prefix + "/" + hex.EncodeToString(sum[:])
}

// LegacyObjectID extracts the object id from a pre-sha256 key of the form
// `books/<user_id>/<32 hex object id>`. ok is false for any key not in that
// shape — including keys already on the sha256 scheme — so re-keying stays
// idempotent and never mis-reads a current key as a legacy one.
func LegacyObjectID(key string) (objectID string, ok bool) {
	parts := strings.Split(key, "/")
	if len(parts) != 3 || parts[0] != Prefix {
		return "", false
	}
	uid, err := strconv.ParseInt(parts[1], 10, 64)
	if err != nil || uid <= 0 {
		return "", false
	}
	if len(parts[2]) != 32 || !isLowerHex(parts[2]) {
		return "", false
	}
	return parts[2], true
}

func isLowerHex(s string) bool {
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

// AssetKey derives the bucket-relative object key for a book asset revision.
// It binds the key to the owner and book (sha256 of userID:bookID), so paths
// never expose the sequential ids, and appends the asset kind and revision.
// The server is the only caller; clients never choose asset keys.
func AssetKey(userID, bookID int64, kind string, revision int64) string {
	sum := sha256.Sum256([]byte(strconv.FormatInt(userID, 10) + ":" + strconv.FormatInt(bookID, 10)))
	return Prefix + "/" + hex.EncodeToString(sum[:]) + "/assets/" + kind + "/" + strconv.FormatInt(revision, 10)
}
