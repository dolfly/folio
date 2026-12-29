package main

import (
	"net/http"
	"net/http/httputil"
	"net/url"
)

// newAPIProxy returns a handler that forwards the SPA's requests under the
// `folio://` scheme's /api subtree (folio://localhost/api/…) to the gin server.
// The page asks for paths that already carry the /api prefix the server's
// routes use, so the proxy forwards them unchanged: a request for
// folio://localhost/api/auth/login reaches POST /api/auth/login — the same
// route the web build calls. FOLIO_SERVER_URL is the bare server origin.
func newAPIProxy(serverURL string) (http.Handler, error) {
	u, err := url.Parse(serverURL)
	if err != nil {
		return nil, err
	}
	// Forward the request path as-is (it already includes /api); a stray path
	// on FOLIO_SERVER_URL must not become a second prefix.
	u.Path = ""
	return httputil.NewSingleHostReverseProxy(u), nil
}
