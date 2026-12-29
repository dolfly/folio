package storage

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"os/exec"
	"strings"
)

// RC is the production ObjectStore: it shells out to the `rc` CLI, which
// carries the S3 endpoint and credentials in its own alias configuration.
// Neither the endpoint secret nor any key material appears in this process,
// on a command line we construct, or in this repository.
type RC struct {
	// Bin is the path (or bare name, resolved via PATH) of the rc binary.
	Bin string
	// Alias is the rc alias name, e.g. "fnnas".
	Alias string
	// Bucket is the bucket within that alias, e.g. "folio".
	Bucket string
}

// NewRC builds an RC store with the given wiring, defaulting empty fields to
// the folio deployment's values.
func NewRC(bin, alias, bucket string) *RC {
	if bin == "" {
		bin = "rc"
	}
	if alias == "" {
		alias = "fnnas"
	}
	if bucket == "" {
		bucket = "folio"
	}
	return &RC{Bin: bin, Alias: alias, Bucket: bucket}
}

// remote turns a bucket-relative key into the `alias/bucket/key` path the rc
// CLI expects.
func (r *RC) remote(key string) string {
	return r.Alias + "/" + r.Bucket + "/" + key
}

// Put streams r into the object at key, setting its content type.
func (r *RC) Put(ctx context.Context, key, contentType string, body io.Reader) error {
	if contentType == "" {
		contentType = "application/octet-stream"
	}
	cmd := exec.CommandContext(ctx, r.Bin, "pipe", r.remote(key), "--content-type", contentType, "--no-progress")
	cmd.Stdin = body
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("rc pipe %s: %w: %s", key, err, strings.TrimSpace(stderr.String()))
	}
	return nil
}

// Get streams the object at key to w. A missing object yields ErrNotFound and
// writes nothing to w.
func (r *RC) Get(ctx context.Context, key string, w io.Writer) error {
	cmd := exec.CommandContext(ctx, r.Bin, "object", "show", r.remote(key), "--no-progress")
	cmd.Stdout = w
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		if isNotFound(stderr.String()) {
			return ErrNotFound
		}
		return fmt.Errorf("rc object show %s: %w: %s", key, err, strings.TrimSpace(stderr.String()))
	}
	return nil
}

// Delete removes the object at key. The rc CLI treats a missing object as a
// successful removal, so Delete is idempotent.
func (r *RC) Delete(ctx context.Context, key string) error {
	cmd := exec.CommandContext(ctx, r.Bin, "object", "remove", r.remote(key), "--force", "--no-progress")
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("rc object remove %s: %w: %s", key, err, strings.TrimSpace(stderr.String()))
	}
	return nil
}

func isNotFound(stderr string) bool {
	return strings.Contains(stderr, "Not found")
}

// Compile-time check that RC satisfies ObjectStore.
var _ ObjectStore = (*RC)(nil)
