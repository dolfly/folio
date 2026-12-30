package api

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/dolfly/folio/server/internal/auth"
	"github.com/dolfly/folio/server/internal/database"
	"github.com/dolfly/folio/server/internal/store"
)

// newStaticServer builds a Server wired to a temp SPA dist/ and returns the
// router plus the dist directory contents laid out for the tests below.
func newStaticServer(t *testing.T) (*gin.Engine, string) {
	t.Helper()
	gin.SetMode(gin.TestMode)

	db, err := database.Open(":memory:")
	if err != nil {
		t.Fatalf("open database: %v", err)
	}
	t.Cleanup(func() { db.Close() })
	if err := database.Migrate(db); err != nil {
		t.Fatalf("migrate: %v", err)
	}

	dist := t.TempDir()
	write := func(rel, content string) {
		t.Helper()
		full := filepath.Join(dist, rel)
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatalf("mkdir: %v", err)
		}
		if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
			t.Fatalf("write %s: %v", rel, err)
		}
	}
	write("index.html", "<html>folio spa</html>")
	write("assets/app.js", "console.log('app');")

	srv := NewServer(store.New(db), auth.NewTokenManager(testSecret, time.Hour), newFakeObjectStore()).
		WithStaticDir(dist)
	return srv.Router(), dist
}

func TestStaticServesIndexAtRoot(t *testing.T) {
	r, _ := newStaticServer(t)

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	r.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("GET / = %d, want 200 (body %q)", rec.Code, rec.Body.String())
	}
	if got := rec.Body.String(); !strings.Contains(got, "folio spa") {
		t.Fatalf("GET / body = %q, want it to contain the index.html content", got)
	}
}

func TestStaticFallsBackToIndexForDeepLinks(t *testing.T) {
	r, _ := newStaticServer(t)

	// A history-mode deep link has no matching file; the SPA router resolves it.
	for _, p := range []string{"/shelf", "/books/abc-123", "/settings"} {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, p, nil)
		r.ServeHTTP(rec, req)

		if rec.Code != http.StatusOK {
			t.Errorf("GET %s = %d, want 200", p, rec.Code)
		}
		if got := rec.Body.String(); !strings.Contains(got, "folio spa") {
			t.Errorf("GET %s body = %q, want index.html content", p, got)
		}
	}
}

func TestStaticServesRealFiles(t *testing.T) {
	r, _ := newStaticServer(t)

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/assets/app.js", nil)
	r.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("GET /assets/app.js = %d, want 200", rec.Code)
	}
	if got := rec.Body.String(); got != "console.log('app');" {
		t.Fatalf("GET /assets/app.js body = %q, want the file content", got)
	}
}

func TestStaticNeverServesAPIFallback(t *testing.T) {
	r, _ := newStaticServer(t)

	// An unmatched /api path must keep the JSON 404, never the HTML fallback.
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/does-not-exist", nil)
	r.ServeHTTP(rec, req)

	if rec.Code != http.StatusNotFound {
		t.Fatalf("GET /api/does-not-exist = %d, want 404", rec.Code)
	}
	if got := rec.Body.String(); strings.Contains(got, "folio spa") {
		t.Fatalf("GET /api/does-not-exist served the SPA index.html: %q", got)
	}
	if ct := rec.Header().Get("Content-Type"); !strings.Contains(ct, "application/json") {
		t.Fatalf("GET /api/does-not-exist Content-Type = %q, want JSON", ct)
	}
}
