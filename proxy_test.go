package main

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestNewAPIProxyForwardsAPIPathUnchanged(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/auth/login" {
			t.Errorf("path = %q, want /api/auth/login", r.URL.Path)
		}
		if got := r.Header.Get("Authorization"); got != "Bearer tok" {
			t.Errorf("Authorization = %q, want Bearer tok", got)
		}
		_, _ = io.WriteString(w, "ok")
	}))
	defer server.Close()

	proxy, err := newAPIProxy(server.URL)
	if err != nil {
		t.Fatalf("newAPIProxy: %v", err)
	}

	// The request the page makes to folio://localhost/api/auth/login.
	req := httptest.NewRequest(http.MethodPost, "folio://localhost/api/auth/login", strings.NewReader(`{"username":"alice"}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer tok")
	rec := httptest.NewRecorder()
	proxy.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	if rec.Body.String() != "ok" {
		t.Fatalf("body = %q, want ok", rec.Body.String())
	}
}

func TestNewAPIProxyDropsAStrayServerPath(t *testing.T) {
	// FOLIO_SERVER_URL is a bare origin; if it is misconfigured with a path
	// (e.g. .../api), the proxy must not turn it into a second prefix — the
	// request path already carries /api.
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/settings" {
			t.Errorf("path = %q, want /api/settings", r.URL.Path)
		}
	}))
	defer server.Close()

	for _, target := range []string{server.URL + "/api", server.URL + "/api/", server.URL + "/"} {
		proxy, err := newAPIProxy(target)
		if err != nil {
			t.Fatalf("newAPIProxy(%q): %v", target, err)
		}
		req := httptest.NewRequest(http.MethodGet, "folio://localhost/api/settings", nil)
		rec := httptest.NewRecorder()
		proxy.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("target %q: status = %d, want 200", target, rec.Code)
		}
	}
}

func TestNewAPIProxyRejectsABadURL(t *testing.T) {
	if _, err := newAPIProxy("://bad"); err == nil {
		t.Fatal("expected an error for a malformed URL")
	}
}
