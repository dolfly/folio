package storage

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// stubRC is a minimal `rc` stand-in. It records its argv and emulates the
// three commands RC drives: `pipe` (read stdin to a fixed object file),
// `object show` (cat that file, or "Not found" + exit 5), and `object remove`
// (no-op). Tests seed STUB_OBJECT and read STUB_LOG to assert on argv.
const stubRC = `#!/bin/sh
set -u
printf '%s\n' "$*" >> "$STUB_LOG"
case "$1" in
  pipe)
    cat > "$STUB_OBJECT"
    exit 0
    ;;
  object)
    case "$2" in
      show)
        if [ -f "$STUB_OBJECT" ]; then
          cat "$STUB_OBJECT"
        else
          echo "Not found: $3" >&2
          exit 5
        fi
        ;;
      remove)
        exit 0
        ;;
      *) exit 1 ;;
    esac
    ;;
  *) exit 1 ;;
esac
`

func newStubRC(t *testing.T) (rc *RC, dir string) {
	t.Helper()
	dir = t.TempDir()
	bin := filepath.Join(dir, "rc")
	if err := os.WriteFile(bin, []byte(stubRC), 0o755); err != nil {
		t.Fatalf("write stub: %v", err)
	}
	t.Setenv("STUB_LOG", filepath.Join(dir, "log"))
	t.Setenv("STUB_OBJECT", filepath.Join(dir, "object"))
	return NewRC(bin, "fnnas", "folio"), dir
}

func stubLog(t *testing.T, dir string) []string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(dir, "log"))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		t.Fatalf("read log: %v", err)
	}
	return strings.Split(strings.TrimSpace(string(b)), "\n")
}

func TestRCRemoteKey(t *testing.T) {
	rc := NewRC("", "", "")
	if got := rc.remote("books/1/abc"); got != "fnnas/folio/books/1/abc" {
		t.Fatalf("remote = %q", got)
	}
}

func TestRCPutArgsAndStdin(t *testing.T) {
	rc, dir := newStubRC(t)
	ctx := context.Background()

	if err := rc.Put(ctx, "books/7/x", "application/pdf", strings.NewReader("hello")); err != nil {
		t.Fatalf("Put: %v", err)
	}

	lines := stubLog(t, dir)
	if len(lines) == 0 {
		t.Fatal("stub recorded no argv")
	}
	got := lines[0]
	for _, want := range []string{"pipe", "fnnas/folio/books/7/x", "--content-type", "application/pdf", "--no-progress"} {
		if !strings.Contains(got, want) {
			t.Errorf("argv %q missing %q", got, want)
		}
	}

	obj, err := os.ReadFile(filepath.Join(dir, "object"))
	if err != nil {
		t.Fatalf("read object: %v", err)
	}
	if string(obj) != "hello" {
		t.Fatalf("object = %q", obj)
	}
}

func TestRCGetRoundTrip(t *testing.T) {
	rc, _ := newStubRC(t)
	ctx := context.Background()

	if err := rc.Put(ctx, "books/1/k", "text/plain", strings.NewReader("payload")); err != nil {
		t.Fatalf("Put: %v", err)
	}
	var out bytes.Buffer
	if err := rc.Get(ctx, "books/1/k", &out); err != nil {
		t.Fatalf("Get: %v", err)
	}
	if out.String() != "payload" {
		t.Fatalf("Get = %q, want payload", out.String())
	}
}

func TestRCGetNotFound(t *testing.T) {
	rc, _ := newStubRC(t)
	ctx := context.Background()

	var out bytes.Buffer
	err := rc.Get(ctx, "books/1/missing", &out)
	if !errors.Is(err, ErrNotFound) {
		t.Fatalf("Get missing = %v, want ErrNotFound", err)
	}
	if out.Len() != 0 {
		t.Fatalf("Get missing wrote %d bytes, want 0", out.Len())
	}
}

func TestRCDeleteArgs(t *testing.T) {
	rc, dir := newStubRC(t)
	ctx := context.Background()

	if err := rc.Delete(ctx, "books/1/k"); err != nil {
		t.Fatalf("Delete: %v", err)
	}
	lines := stubLog(t, dir)
	if len(lines) == 0 {
		t.Fatal("stub recorded no argv")
	}
	got := lines[0]
	for _, want := range []string{"object", "remove", "fnnas/folio/books/1/k", "--force", "--no-progress"} {
		if !strings.Contains(got, want) {
			t.Errorf("argv %q missing %q", got, want)
		}
	}
}
