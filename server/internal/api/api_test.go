package api

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/dolfly/folio/server/internal/auth"
	"github.com/dolfly/folio/server/internal/database"
	"github.com/dolfly/folio/server/internal/storage"
	"github.com/dolfly/folio/server/internal/store"
)

const testSecret = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

// newTestServer builds a Server backed by an in-memory SQLite database with
// migrations applied, wired to a real gin router.
func newTestServer(t *testing.T) *gin.Engine {
	t.Helper()
	r, _ := newTestServerWithStore(t)
	return r
}

// newTestServerWithStore is newTestServer but also returns the in-memory
// object store so a test can assert on blob cleanup directly.
func newTestServerWithStore(t *testing.T) (*gin.Engine, *fakeObjectStore) {
	t.Helper()
	objects := newFakeObjectStore()
	return newTestServerWithObjectStore(t, objects), objects
}

// newTestServerWithObjectStore is newTestServerWithStore with a
// caller-supplied object store, so a test can inject a failing store to
// exercise the best-effort cleanup path.
func newTestServerWithObjectStore(t *testing.T, objects storage.ObjectStore) *gin.Engine {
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

	srv := NewServer(store.New(db), auth.NewTokenManager(testSecret, time.Hour), objects)
	return srv.Router()
}

func doJSON(t *testing.T, r *gin.Engine, method, path, token string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var buf bytes.Buffer
	if body != nil {
		if err := json.NewEncoder(&buf).Encode(body); err != nil {
			t.Fatalf("encode body: %v", err)
		}
	}
	req := httptest.NewRequest(method, path, &buf)
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)
	return w
}

func decodeBody(t *testing.T, w *httptest.ResponseRecorder, out any) {
	t.Helper()
	if err := json.Unmarshal(w.Body.Bytes(), out); err != nil {
		t.Fatalf("decode response %q: %v", w.Body.String(), err)
	}
}

type authResponse struct {
	Token string       `json:"token"`
	User  userResponse `json:"user"`
}

func register(t *testing.T, r *gin.Engine, username, password string) (int, authResponse) {
	t.Helper()
	w := doJSON(t, r, http.MethodPost, "/api/auth/register", "", map[string]string{
		"username": username, "password": password,
	})
	var out authResponse
	decodeBody(t, w, &out)
	return w.Code, out
}

func TestRegisterAndLogin(t *testing.T) {
	r := newTestServer(t)

	code, reg := register(t, r, "alice", "password123")
	if code != http.StatusCreated {
		t.Fatalf("register status = %d, want 201", code)
	}
	if reg.Token == "" {
		t.Fatal("register did not return a token")
	}
	if reg.User.Username != "alice" {
		t.Fatalf("user.Username = %q, want alice", reg.User.Username)
	}
	if reg.User.ID == 0 {
		t.Fatal("user.ID is zero")
	}

	// Login with the same credentials succeeds.
	w := doJSON(t, r, http.MethodPost, "/api/auth/login", "", map[string]string{
		"username": "alice", "password": "password123",
	})
	if w.Code != http.StatusOK {
		t.Fatalf("login status = %d, body %s", w.Code, w.Body.String())
	}
}

func TestRegisterDuplicateUsername(t *testing.T) {
	r := newTestServer(t)

	if code, _ := register(t, r, "bob", "password123"); code != http.StatusCreated {
		t.Fatalf("first register = %d", code)
	}
	if code, _ := register(t, r, "bob", "password123"); code != http.StatusConflict {
		t.Fatalf("duplicate register = %d, want 409", code)
	}
	// Case-insensitive: "Bob" collides with "bob".
	if code, _ := register(t, r, "Bob", "password123"); code != http.StatusConflict {
		t.Fatalf("case-variant register = %d, want 409", code)
	}
}

func TestLoginErrorPaths(t *testing.T) {
	r := newTestServer(t)
	if code, _ := register(t, r, "carol", "password123"); code != http.StatusCreated {
		t.Fatalf("register = %d", code)
	}

	tests := []struct {
		name     string
		username string
		password string
		wantCode int
	}{
		{"wrong password", "carol", "wrong-password", http.StatusUnauthorized},
		{"unknown user", "ghost", "password123", http.StatusUnauthorized},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			w := doJSON(t, r, http.MethodPost, "/api/auth/login", "", map[string]string{
				"username": tt.username, "password": tt.password,
			})
			if w.Code != tt.wantCode {
				t.Fatalf("login = %d, want %d (body %s)", w.Code, tt.wantCode, w.Body.String())
			}
		})
	}
}

func TestLoginIsCaseInsensitive(t *testing.T) {
	r := newTestServer(t)
	if code, _ := register(t, r, "Dave", "password123"); code != http.StatusCreated {
		t.Fatalf("register = %d", code)
	}
	w := doJSON(t, r, http.MethodPost, "/api/auth/login", "", map[string]string{
		"username": "dave", "password": "password123",
	})
	if w.Code != http.StatusOK {
		t.Fatalf("login = %d, want 200 (body %s)", w.Code, w.Body.String())
	}
}

func TestRegisterValidation(t *testing.T) {
	r := newTestServer(t)
	tests := []struct {
		name     string
		username string
		password string
		wantCode int
	}{
		{"short username", "ab", "password123", http.StatusBadRequest},
		{"bad username chars", "a b c", "password123", http.StatusBadRequest},
		{"short password", "eve", "short", http.StatusBadRequest},
		{"empty username", "", "password123", http.StatusBadRequest},
		{"empty password", "frank", "", http.StatusBadRequest},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			w := doJSON(t, r, http.MethodPost, "/api/auth/register", "", map[string]string{
				"username": tt.username, "password": tt.password,
			})
			if w.Code != tt.wantCode {
				t.Fatalf("register = %d, want %d (body %s)", w.Code, tt.wantCode, w.Body.String())
			}
		})
	}
}

func TestSettingsRoundTrip(t *testing.T) {
	r := newTestServer(t)
	_, reg := register(t, r, "alice", "password123")

	// Empty before first write.
	w := doJSON(t, r, http.MethodGet, "/api/settings", reg.Token, nil)
	if w.Code != http.StatusOK {
		t.Fatalf("get settings = %d (body %s)", w.Code, w.Body.String())
	}
	var empty struct {
		Settings settingsMap `json:"settings"`
	}
	decodeBody(t, w, &empty)
	if len(empty.Settings) != 0 {
		t.Fatalf("expected empty settings, got %v", empty.Settings)
	}

	// Write then read back the same document.
	want := settingsMap{
		"folio.binding": "leather",
		"folio.paper":   "antique",
	}
	w = doJSON(t, r, http.MethodPut, "/api/settings", reg.Token, map[string]settingsMap{
		"settings": want,
	})
	if w.Code != http.StatusOK {
		t.Fatalf("put settings = %d (body %s)", w.Code, w.Body.String())
	}

	w = doJSON(t, r, http.MethodGet, "/api/settings", reg.Token, nil)
	var got struct {
		Settings settingsMap `json:"settings"`
	}
	decodeBody(t, w, &got)
	if len(got.Settings) != len(want) {
		t.Fatalf("settings len = %d, want %d", len(got.Settings), len(want))
	}
	for k, v := range want {
		if got.Settings[k] != v {
			t.Errorf("settings[%q] = %q, want %q", k, got.Settings[k], v)
		}
	}
}

func TestSettingsPersistAcrossToken(t *testing.T) {
	r := newTestServer(t)
	_, reg := register(t, r, "alice", "password123")

	want := settingsMap{"folio.room": "study"}
	if w := doJSON(t, r, http.MethodPut, "/api/settings", reg.Token, map[string]settingsMap{"settings": want}); w.Code != http.StatusOK {
		t.Fatalf("put = %d (body %s)", w.Code, w.Body.String())
	}

	// A fresh login (new token, like "another device") sees the same data.
	w := doJSON(t, r, http.MethodPost, "/api/auth/login", "", map[string]string{
		"username": "alice", "password": "password123",
	})
	var login authResponse
	decodeBody(t, w, &login)
	if login.Token == "" {
		t.Fatal("no token from login")
	}

	w = doJSON(t, r, http.MethodGet, "/api/settings", login.Token, nil)
	var got struct {
		Settings settingsMap `json:"settings"`
	}
	decodeBody(t, w, &got)
	if got.Settings["folio.room"] != "study" {
		t.Fatalf("settings after re-login = %v", got.Settings)
	}
}

func TestSettingsRequireAuth(t *testing.T) {
	r := newTestServer(t)

	for _, tc := range []struct {
		method, path string
	}{
		{http.MethodGet, "/api/settings"},
		{http.MethodPut, "/api/settings"},
		{http.MethodGet, "/api/me"},
	} {
		w := doJSON(t, r, tc.method, tc.path, "", nil)
		if w.Code != http.StatusUnauthorized {
			t.Errorf("%s %s without token = %d, want 401", tc.method, tc.path, w.Code)
		}
	}
}

func TestSettingsRejectBadBody(t *testing.T) {
	r := newTestServer(t)
	_, reg := register(t, r, "alice", "password123")

	// A non-object (array) body is rejected.
	w := doJSON(t, r, http.MethodPut, "/api/settings", reg.Token, map[string]any{
		"settings": []string{"folio.x"},
	})
	if w.Code != http.StatusBadRequest {
		t.Fatalf("array settings = %d, want 400 (body %s)", w.Code, w.Body.String())
	}

	// Non-string values are rejected (localStorage is string-only).
	w = doJSON(t, r, http.MethodPut, "/api/settings", reg.Token, map[string]any{
		"settings": map[string]any{"folio.n": 42},
	})
	if w.Code != http.StatusBadRequest {
		t.Fatalf("non-string settings = %d, want 400 (body %s)", w.Code, w.Body.String())
	}
}

func TestMe(t *testing.T) {
	r := newTestServer(t)
	_, reg := register(t, r, "alice", "password123")

	w := doJSON(t, r, http.MethodGet, "/api/me", reg.Token, nil)
	if w.Code != http.StatusOK {
		t.Fatalf("me = %d (body %s)", w.Code, w.Body.String())
	}
	var out struct {
		User userResponse `json:"user"`
	}
	decodeBody(t, w, &out)
	if out.User.Username != "alice" {
		t.Fatalf("me username = %q", out.User.Username)
	}
}
