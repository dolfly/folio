// TO black-box tests (DO-786): drive the desktop shell's folio://api reverse
// proxy against the REAL gin server binary (built from ./server), the same
// wiring the MyGo window uses at runtime — page fetch to folio://localhost/api/**,
// Go proxy, server /api/**. Unlike proxy_test.go (fake upstream), this proves the
// contract the SPA client (src/api/client.ts) depends on, end to end:
//
//   register 201 {token,user} · duplicate 409 username_taken ·
//   login 200 / wrong password 401 invalid_credentials · me 200 ·
//   settings GET/PUT round trip · no-token 401 unauthorized on
//   /settings /me /books (books = the DO-785 routes the desktop reaches
//   through the same proxy path).
//
// The server needs no S3 for any of this: the rc object store is only touched
// by authenticated book content calls, which these tests never make.
package main

import (
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// buildAndStartServer compiles ./server and starts it on a random loopback
// port with a throwaway SQLite database. It returns the server's base URL.
func buildAndStartServer(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	bin := filepath.Join(dir, "folio-server")

	build := exec.Command("go", "build", "-o", bin, "./cmd/server")
	build.Dir = "server"
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build server: %v\n%s", err, out)
	}

	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("reserve port: %v", err)
	}
	addr := l.Addr().String()
	_ = l.Close()

	srv := exec.Command(bin)
	srv.Env = append(os.Environ(),
		"FOLIO_ADDR="+addr,
		"FOLIO_DB_PATH="+filepath.Join(dir, "folio.db"),
		// Test-only secret; never a real credential. >= 32 bytes to avoid the
		// weak-secret warning path mattering.
		"FOLIO_JWT_SECRET=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
		"GIN_MODE=release",
	)
	var logBuf strings.Builder
	srv.Stdout, srv.Stderr = &logBuf, &logBuf
	if err := srv.Start(); err != nil {
		t.Fatalf("start server: %v", err)
	}
	t.Cleanup(func() {
		_ = srv.Process.Kill()
		_ = srv.Wait()
		if t.Failed() {
			t.Logf("server log:\n%s", logBuf.String())
		}
	})

	base := "http://" + addr
	deadline := time.Now().Add(20 * time.Second)
	for {
		// Any HTTP response (401 here) means the server is up.
		if _, err := http.Get(base + "/api/settings"); err == nil {
			return base
		}
		if time.Now().After(deadline) {
			t.Fatalf("server did not come up at %s; log:\n%s", base, logBuf.String())
		}
		time.Sleep(100 * time.Millisecond)
	}
}

// apiCall issues one request the way the SPA does inside the MyGo shell — to
// folio://localhost/api<path> — through the desktop proxy, and returns the response.
func apiCall(t *testing.T, proxy http.Handler, method, path, token string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var reader *strings.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal body: %v", err)
		}
		reader = strings.NewReader(string(raw))
	} else {
		reader = strings.NewReader("")
	}
	req := httptest.NewRequest(method, "folio://localhost/api"+path, reader)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	rec := httptest.NewRecorder()
	proxy.ServeHTTP(rec, req)
	return rec
}

func decodeBody(t *testing.T, rec *httptest.ResponseRecorder) map[string]any {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &m); err != nil {
		t.Fatalf("response is not JSON: %v; body %q", err, rec.Body.String())
	}
	return m
}

func errorCode(t *testing.T, rec *httptest.ResponseRecorder) string {
	t.Helper()
	m := decodeBody(t, rec)
	env, ok := m["error"].(map[string]any)
	if !ok {
		t.Fatalf("missing error envelope in %q", rec.Body.String())
	}
	code, _ := env["code"].(string)
	if code == "" {
		t.Fatalf("missing error.code in %q", rec.Body.String())
	}
	if msg, _ := env["message"].(string); msg == "" {
		t.Fatalf("missing error.message in %q", rec.Body.String())
	}
	return code
}

func TestDesktopProxyAgainstRealServer(t *testing.T) {
	proxy, err := newAPIProxy(buildAndStartServer(t))
	if err != nil {
		t.Fatalf("newAPIProxy: %v", err)
	}

	creds := map[string]any{"username": "alice", "password": "password123"}

	// Register through the desktop path: 201 with the client contract fields.
	rec := apiCall(t, proxy, http.MethodPost, "/auth/register", "", creds)
	if rec.Code != http.StatusCreated {
		t.Fatalf("register: status = %d, want 201; body %q", rec.Code, rec.Body.String())
	}
	m := decodeBody(t, rec)
	token, _ := m["token"].(string)
	if token == "" {
		t.Fatalf("register: no token in %q", rec.Body.String())
	}
	user, _ := m["user"].(map[string]any)
	if user["username"] != "alice" || user["id"] == nil {
		t.Fatalf("register: bad user in %q", rec.Body.String())
	}

	// Duplicate registration is rejected with the documented code.
	rec = apiCall(t, proxy, http.MethodPost, "/auth/register", "", creds)
	if rec.Code != http.StatusConflict {
		t.Fatalf("duplicate register: status = %d, want 409; body %q", rec.Code, rec.Body.String())
	}
	if code := errorCode(t, rec); code != "username_taken" {
		t.Fatalf("duplicate register: error code = %q, want username_taken", code)
	}

	// Wrong password: 401 invalid_credentials, same envelope as documented.
	rec = apiCall(t, proxy, http.MethodPost, "/auth/login", "", map[string]any{"username": "alice", "password": "wrong-password"})
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("login wrong password: status = %d, want 401", rec.Code)
	}
	if code := errorCode(t, rec); code != "invalid_credentials" {
		t.Fatalf("login wrong password: error code = %q, want invalid_credentials", code)
	}

	// Correct login through the proxy returns a fresh token.
	rec = apiCall(t, proxy, http.MethodPost, "/auth/login", "", creds)
	if rec.Code != http.StatusOK {
		t.Fatalf("login: status = %d, want 200; body %q", rec.Code, rec.Body.String())
	}
	token, _ = decodeBody(t, rec)["token"].(string)
	if token == "" {
		t.Fatalf("login: no token in %q", rec.Body.String())
	}

	// GET /me with the proxied Authorization header.
	rec = apiCall(t, proxy, http.MethodGet, "/me", token, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("me: status = %d, want 200; body %q", rec.Code, rec.Body.String())
	}
	if u, _ := decodeBody(t, rec)["user"].(map[string]any); u["username"] != "alice" {
		t.Fatalf("me: bad user in %q", rec.Body.String())
	}

	// Fresh account has empty settings (200, not 404).
	rec = apiCall(t, proxy, http.MethodGet, "/settings", token, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("get settings: status = %d, want 200", rec.Code)
	}
	if s, _ := decodeBody(t, rec)["settings"].(map[string]any); len(s) != 0 {
		t.Fatalf("fresh settings not empty: %q", rec.Body.String())
	}

	// PUT then GET round-trips the exact folio.* keys the SPA syncs.
	want := map[string]any{"settings": map[string]any{"folio.theme": "dark", "folio.font.size": "18"}}
	rec = apiCall(t, proxy, http.MethodPut, "/settings", token, want)
	if rec.Code != http.StatusOK {
		t.Fatalf("put settings: status = %d, want 200; body %q", rec.Code, rec.Body.String())
	}
	rec = apiCall(t, proxy, http.MethodGet, "/settings", token, nil)
	got, _ := decodeBody(t, rec)["settings"].(map[string]any)
	if got["folio.theme"] != "dark" || got["folio.font.size"] != "18" {
		t.Fatalf("settings round trip mismatch: %q", rec.Body.String())
	}

	// Whole-document replace: PUT again without folio.font.size, it is gone.
	rec = apiCall(t, proxy, http.MethodPut, "/settings", token, map[string]any{"settings": map[string]any{"folio.theme": "light"}})
	if rec.Code != http.StatusOK {
		t.Fatalf("put settings 2: status = %d, want 200", rec.Code)
	}
	rec = apiCall(t, proxy, http.MethodGet, "/settings", token, nil)
	got, _ = decodeBody(t, rec)["settings"].(map[string]any)
	if got["folio.theme"] != "light" || len(got) != 1 {
		t.Fatalf("whole-document replace not honored: %q", rec.Body.String())
	}

	// Non-string settings value is rejected with the documented envelope.
	rec = apiCall(t, proxy, http.MethodPut, "/settings", token, map[string]any{"settings": map[string]any{"folio.theme": 42}})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("put non-string settings: status = %d, want 400", rec.Code)
	}
	if code := errorCode(t, rec); code != "invalid_request" {
		t.Fatalf("put non-string settings: error code = %q, want invalid_request", code)
	}

	// Every authed family the desktop talks to rejects missing tokens with the
	// documented 401 — including the DO-785 books routes reached through the
	// same folio://api/ proxy path (no S3 involved before the auth gate).
	for _, path := range []string{"/me", "/settings", "/books"} {
		rec = apiCall(t, proxy, http.MethodGet, path, "", nil)
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("GET %s without token: status = %d, want 401", path, rec.Code)
		}
		if code := errorCode(t, rec); code != "unauthorized" {
			t.Fatalf("GET %s without token: error code = %q, want unauthorized", path, code)
		}
	}

	// An unknown user cannot log in, and the error must not reveal which part
	// failed (same envelope as the wrong-password case).
	rec = apiCall(t, proxy, http.MethodPost, "/auth/login", "", map[string]any{"username": "nosuchuser", "password": "password123"})
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("login unknown user: status = %d, want 401", rec.Code)
	}
	if code := errorCode(t, rec); code != "invalid_credentials" {
		t.Fatalf("login unknown user: error code = %q, want invalid_credentials", code)
	}

	fmt.Println("desktop folio://api/ proxy ↔ real server: register/login/me/settings/books contract OK")
}
