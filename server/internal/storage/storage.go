// Package storage abstracts the S3-compatible object storage that book files
// live in. The production implementation (RC) shells out to the `rc` CLI,
// which reads its own alias configuration (endpoint + credentials) and never
// exposes credentials to this process. Tests swap in an in-memory fake, so no
// test ever touches a real bucket.
package storage

import (
	"context"
	"errors"
	"io"
)

// ErrNotFound reports that an object does not exist in the backing store.
var ErrNotFound = errors.New("object not found")

// ObjectStore is the blob-storage seam the API handlers depend on. Keys are
// bucket-relative (e.g. "books/1/abcd..."), never the alias or bucket name.
type ObjectStore interface {
	// Put stores the bytes read from r under key with the given content type.
	// The content type may be empty, in which case the store uses a sensible
	// default. Put is not idempotent: it overwrites an existing object.
	Put(ctx context.Context, key, contentType string, r io.Reader) error
	// Get streams the object at key to w. It returns ErrNotFound (without
	// writing anything to w) if the object does not exist.
	Get(ctx context.Context, key string, w io.Writer) error
	// Delete removes the object at key. Deleting a missing object is a no-op,
	// not an error (idempotent).
	Delete(ctx context.Context, key string) error
}
