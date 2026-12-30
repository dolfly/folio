// TO black-box tests (DO-792): the folio:// single-scheme wiring, live over
// HTTP. newFolioHandler must serve the embedded SPA at / and client-side
// routes, keep real asset paths out of the index.html fallback, and forward
// /api/** to the REAL gin server (built from ./server, as in
// proxy_blackbox_test.go) — the exact split the MyGo window drives at
// runtime once the page source itself moves to folio://. GO's
// proxy_routing_test.go covers the same handler with a fake upstream and an
// in-memory recorder; these tests prove it end to end through a live
// socket and the real server binary.
package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/egoist/mygo"
)

// startFolioSchemeServer wires newFolioHandler exactly as main.go does —
// embedded SPA via mygo.SetFrontend, /api proxy to the real gin server —
// and serves it on a live loopback HTTP server, standing in for the
// folio:// scheme endpoint.
func startFolioSchemeServer(t *testing.T) *httptest.Server {
	t.Helper()

	apiProxy, err := newAPIProxy(buildAndStartServer(t))
	if err != nil {
		t.Fatalf("newAPIProxy: %v", err)
	}

	prev := mygo.FrontendFS()
	mygo.SetFrontend(fstest.MapFS{
		"index.html":    {Data: []byte("<html>folio-spa</html>")},
		"assets/app.js": {Data: []byte("console.log('spa')")},
	})
	t.Cleanup(func() { mygo.SetFrontend(prev) })

	srv := httptest.NewServer(newFolioHandler(apiProxy))
	t.Cleanup(srv.Close)
	return srv
}

// TestFolioSchemeFullChain proves the page-facing contract of the unified
// folio:// origin: one handler serves both the SPA and the API, and the
// /api subtree reaches the real server with auth headers intact.
func TestFolioSchemeFullChain(t *testing.T) {
	srv := startFolioSchemeServer(t)

	// A real register round trip through the handler's /api routing.
	res, body := doJSON(t, http.MethodPost, srv.URL+"/api/auth/register", "",
		map[string]any{"username": "carol", "password": "password123"})
	if res.StatusCode != http.StatusCreated {
		t.Fatalf("register: status = %d, want 201; body %s", res.StatusCode, body)
	}
	token, _ := body["token"].(string)
	if token == "" {
		t.Fatalf("register: no token in %v", body)
	}

	// Authenticated read back through the same handler.
	res, body = doJSON(t, http.MethodGet, srv.URL+"/api/settings", token, nil)
	if res.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/settings: status = %d, want 200; body %s", res.StatusCode, body)
	}

	// Unauthenticated API calls still reach the server and fail there,
	// unaltered (401 + the server's error envelope), not in the SPA fallback.
	res, body = doJSON(t, http.MethodGet, srv.URL+"/api/settings", "", nil)
	if res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("GET /api/settings no token: status = %d, want 401", res.StatusCode)
	}
	if env, ok := body["error"].(map[string]any); !ok || env["code"] == "" {
		t.Fatalf("GET /api/settings no token: missing error envelope in %v", body)
	}
}

// TestFolioSchemeSPAFallback pins the page-source semantics the SPA router
// depends on: extensionless paths fall back to index.html, while missing
// files WITH an extension 404 (a script tag must never receive HTML).
func TestFolioSchemeSPAFallback(t *testing.T) {
	srv := startFolioSchemeServer(t)

	for _, c := range []struct {
		path        string
		wantStatus  int
		wantBody    string
		wantTypeHas string
	}{
		{"/", http.StatusOK, "<html>folio-spa</html>", "text/html"},
		{"/settings", http.StatusOK, "<html>folio-spa</html>", "text/html"},        // client-side route
		{"/reader/book/123", http.StatusOK, "<html>folio-spa</html>", "text/html"}, // nested client-side route
		{"/assets/app.js", http.StatusOK, "console.log('spa')", "javascript"},
		{"/assets/missing.js", http.StatusNotFound, "", ""},                    // no index.html fallback for assets
		{"/api", http.StatusNotFound, "", ""},                                  // bare /api is proxied (gin has no such route -> its plain 404, not the SPA)
		{"/apiverymuch", http.StatusOK, "<html>folio-spa</html>", "text/html"}, // prefix look-alike stays SPA
	} {
		res, err := http.Get(srv.URL + c.path)
		if err != nil {
			t.Fatalf("GET %s: %v", c.path, err)
		}
		raw, _ := io.ReadAll(res.Body)
		res.Body.Close()
		if res.StatusCode != c.wantStatus {
			t.Errorf("GET %s: status = %d, want %d; body %q", c.path, res.StatusCode, c.wantStatus, raw)
			continue
		}
		if c.wantBody != "" && string(raw) != c.wantBody {
			t.Errorf("GET %s: body = %q, want %q", c.path, raw, c.wantBody)
		}
		if c.wantTypeHas != "" && !strings.Contains(res.Header.Get("Content-Type"), c.wantTypeHas) {
			t.Errorf("GET %s: Content-Type = %q, want substring %q", c.path, res.Header.Get("Content-Type"), c.wantTypeHas)
		}
		if c.wantStatus == http.StatusNotFound && strings.Contains(string(raw), "folio-spa") {
			t.Errorf("GET %s: 404 must not serve the SPA index, got %q", c.path, raw)
		}
	}
}

// doJSON issues one JSON request through the live server and decodes the
// JSON response body.
func doJSON(t *testing.T, method, url, token string, payload any) (*http.Response, map[string]any) {
	t.Helper()
	var reader io.Reader
	if payload != nil {
		raw, err := json.Marshal(payload)
		if err != nil {
			t.Fatalf("marshal body: %v", err)
		}
		reader = strings.NewReader(string(raw))
	}
	req, err := http.NewRequest(method, url, reader)
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, url, err)
	}
	defer res.Body.Close()
	raw, _ := io.ReadAll(res.Body)
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatalf("%s %s: response is not JSON: %v; body %q", method, url, err, raw)
	}
	return res, m
}
