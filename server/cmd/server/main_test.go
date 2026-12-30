package main

import "testing"

// version is the release pipeline's ldflags injection point
// (`go build -ldflags "-X main.version=0.1.0"`). The default "dev" marks a
// local, unstamped build. This test pins both the variable name and the
// default so the Dockerfile/release.yml ldflags never silently drift away
// from the symbol they overwrite.
func TestVersionDefault(t *testing.T) {
	if version != "dev" {
		t.Fatalf("version = %q, want default %q", version, "dev")
	}
}
