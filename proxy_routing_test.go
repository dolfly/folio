package main

import (
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"testing/fstest"

	"github.com/egoist/mygo"
)

// The folio:// handler routes /api/** to the server and serves the embedded
// SPA (with client-side routing fallback) for everything else.
func TestFolioHandlerRoutesAPIAndFrontend(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "api:"+r.URL.Path)
	}))
	defer server.Close()

	apiProxy, err := newAPIProxy(server.URL)
	if err != nil {
		t.Fatalf("newAPIProxy: %v", err)
	}

	prev := mygo.FrontendFS()
	mygo.SetFrontend(fstest.MapFS{
		"index.html":    {Data: []byte("<html>folio</html>")},
		"assets/app.js": {Data: []byte("console.log(1)")},
	})
	t.Cleanup(func() { mygo.SetFrontend(prev) })

	handler := newFolioHandler(apiProxy)

	for _, c := range []struct {
		path       string
		wantStatus int
		wantBody   string
	}{
		{"/", http.StatusOK, "<html>folio</html>"},
		{"/assets/app.js", http.StatusOK, "console.log(1)"},
		{"/settings", http.StatusOK, "<html>folio</html>"}, // client-side route
		{"/api", http.StatusOK, "api:/api"},
		{"/api/auth/login", http.StatusOK, "api:/api/auth/login"},
		{"/api/books", http.StatusOK, "api:/api/books"},
	} {
		req := httptest.NewRequest(http.MethodGet, "folio://localhost"+c.path, nil)
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != c.wantStatus {
			t.Errorf("%s: status = %d, want %d", c.path, rec.Code, c.wantStatus)
			continue
		}
		if got := rec.Body.String(); got != c.wantBody {
			t.Errorf("%s: body = %q, want %q", c.path, got, c.wantBody)
		}
	}
}

// Without a frontend set (e.g. `mygo dev`), non-/api paths 404 rather than
// panicking, and /api still proxies.
func TestFolioHandlerNoFrontend(t *testing.T) {
	prev := mygo.FrontendFS()
	mygo.SetFrontend(nil)
	t.Cleanup(func() { mygo.SetFrontend(prev) })

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "api-ok")
	}))
	defer server.Close()

	apiProxy, err := newAPIProxy(server.URL)
	if err != nil {
		t.Fatalf("newAPIProxy: %v", err)
	}
	handler := newFolioHandler(apiProxy)

	req := httptest.NewRequest(http.MethodGet, "folio://localhost/", nil)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusNotFound {
		t.Errorf("no frontend: status = %d, want 404", rec.Code)
	}

	req = httptest.NewRequest(http.MethodGet, "folio://localhost/api/x", nil)
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || rec.Body.String() != "api-ok" {
		t.Errorf("no frontend /api: %d %q", rec.Code, rec.Body.String())
	}
}
