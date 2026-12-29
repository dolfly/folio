package main

import (
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"
)

// newAPIProxy returns a handler that forwards requests made by the SPA to the
// `api://` scheme (api://localhost/…) to the gin server. The target is the
// server's `/api` root, so a request for `/auth/login` reaches
// `POST /api/auth/login` — the same route the web build calls.
func newAPIProxy(serverURL string) (http.Handler, error) {
	u, err := url.Parse(serverURL)
	if err != nil {
		return nil, err
	}
	// The scheme handler already receives the path the page asked for; join it
	// under /api so the SPA can keep using the server's documented route paths.
	u.Path = strings.TrimSuffix(u.Path, "/")
	if !strings.HasSuffix(u.Path, "/api") {
		u.Path += "/api"
	}
	return httputil.NewSingleHostReverseProxy(u), nil
}
