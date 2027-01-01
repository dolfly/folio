package api

// TO black-box cross-verification for the DO-888 book cloud-sync API (PR #29).
// These tests were written independently of the implementation's own tests and
// deliberately attack from different angles: authentication on every route,
// cross-user WRITE isolation (GO's suite covered cross-user GET reads),
// legacy/sync coexistence, revision query parsing, manifest shape fuzzing,
// response information-hiding, and the headline "second device restores"
// acceptance path simulated as an API-level two-device round trip.

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
)

// toManifest upserts a single book and returns its server id.
func toManifest(t *testing.T, r *gin.Engine, token, clientBookID, title string) int64 {
	t.Helper()
	w := putManifest(t, r, token, []manifestInput{{
		ClientBookID: clientBookID,
		Fingerprint:  "fp-" + clientBookID,
		Title:        title,
		Filename:     clientBookID + ".pdf",
		MimeType:     "application/pdf",
		SizeBytes:    100,
		Source:       "pdf",
	}})
	if w.Code != http.StatusOK {
		t.Fatalf("put manifest = %d (body %s)", w.Code, w.Body.String())
	}
	var out manifestListEnvelope
	decodeBody(t, w, &out)
	if len(out.Books) != 1 || out.Books[0].ID == 0 {
		t.Fatalf("manifest upsert = %+v", out.Books)
	}
	return out.Books[0].ID
}

func TestTOSyncEndpointsRejectAnonymous(t *testing.T) {
	r := newTestServer(t)
	_, reg := register(t, r, "alice", "password123")
	id := toManifest(t, r, reg.Token, "b1", "Book")

	cases := []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/api/books/sync/manifest"},
		{http.MethodPut, "/api/books/sync/manifest"},
		{http.MethodGet, fmt.Sprintf("/api/books/%d/state", id)},
		{http.MethodPut, fmt.Sprintf("/api/books/%d/state", id)},
		{http.MethodPatch, fmt.Sprintf("/api/books/%d/state", id)},
		{http.MethodGet, fmt.Sprintf("/api/books/%d/assets", id)},
		{http.MethodGet, fmt.Sprintf("/api/books/%d/assets/original", id)},
	}
	for _, tc := range cases {
		// No token at all.
		w := doJSON(t, r, tc.method, tc.path, "", nil)
		if w.Code != http.StatusUnauthorized {
			t.Errorf("no-token %s %s = %d, want 401", tc.method, tc.path, w.Code)
		}
		// Garbage token.
		w = doJSON(t, r, tc.method, tc.path, "not-a-real-token", nil)
		if w.Code != http.StatusUnauthorized {
			t.Errorf("bad-token %s %s = %d, want 401", tc.method, tc.path, w.Code)
		}
	}
	// Asset upload without a token must also be 401, not 400/404.
	w := uploadAsset(t, r, "", id, "original", "x")
	if w.Code != http.StatusUnauthorized {
		t.Errorf("no-token asset upload = %d, want 401", w.Code)
	}
}

// Cross-user WRITE isolation: bob must not mutate alice's book through any of
// the new sync routes, and per-user client_book_id uniqueness must keep two
// users' same-named books fully separate.
func TestTOCrossUserWriteIsolation(t *testing.T) {
	r := newTestServer(t)
	_, alice := register(t, r, "alice", "password123")
	_, bob := register(t, r, "bob", "password123")
	aliceID := toManifest(t, r, alice.Token, "shared-client-id", "Alice Book")

	// Bob upserts the SAME clientBookId: must create bob's own row, never
	// touch alice's.
	bobID := toManifest(t, r, bob.Token, "shared-client-id", "Bob Book")
	if bobID == aliceID {
		t.Fatal("cross-user upsert returned alice's row id")
	}

	// Bob tries to tombstone alice's book by id/name: his delete only applies
	// to his own row. Delete bob's row, then check alice's is untouched.
	w := putManifest(t, r, bob.Token, []manifestInput{{ClientBookID: "shared-client-id", Deleted: true}})
	if w.Code != http.StatusOK {
		t.Fatalf("bob tombstone = %d", w.Code)
	}
	w = doJSON(t, r, http.MethodGet, "/api/books/sync/manifest", alice.Token, nil)
	var al manifestListEnvelope
	decodeBody(t, w, &al)
	if len(al.Books) != 1 || al.Books[0].DeletedAt != nil || al.Books[0].Title != "Alice Book" {
		t.Fatalf("bob's delete affected alice's book: %+v", al.Books)
	}

	// Bob cannot write state or assets onto alice's numeric book id.
	w = doJSON(t, r, http.MethodPut, fmt.Sprintf("/api/books/%d/state", aliceID), bob.Token, map[string]any{
		"settings":     map[string]any{"evil": true},
		"readingState": map[string]any{},
		"annotations":  map[string]any{},
	})
	if w.Code != http.StatusNotFound {
		t.Errorf("bob PUT state on alice book = %d, want 404", w.Code)
	}
	w = doJSON(t, r, http.MethodPatch, fmt.Sprintf("/api/books/%d/state", aliceID), bob.Token, map[string]any{
		"settings": map[string]any{"evil": true},
	})
	if w.Code != http.StatusNotFound {
		t.Errorf("bob PATCH state on alice book = %d, want 404", w.Code)
	}
	w = uploadAsset(t, r, bob.Token, aliceID, "original", "stolen")
	if w.Code != http.StatusNotFound {
		t.Errorf("bob PUT asset on alice book = %d, want 404", w.Code)
	}

	// And alice's state stays empty after bob's attempts.
	w = doJSON(t, r, http.MethodGet, fmt.Sprintf("/api/books/%d/state", aliceID), alice.Token, nil)
	var st bookStateResponse
	decodeBody(t, w, &st)
	if bytes.Contains(st.Settings, []byte("evil")) {
		t.Fatalf("bob's write leaked into alice's state: %+v", st)
	}
}

// Same fingerprint on different clientBookIds must NOT be merged: explicit
// imports stay distinct books.
func TestTOSameFingerprintKeepsDistinctBooks(t *testing.T) {
	r := newTestServer(t)
	_, reg := register(t, r, "alice", "password123")

	dup := []manifestInput{
		{ClientBookID: "b1", Fingerprint: "samefp:10", Title: "Copy One"},
		{ClientBookID: "b2", Fingerprint: "samefp:10", Title: "Copy Two"},
	}
	w := putManifest(t, r, reg.Token, dup)
	if w.Code != http.StatusOK {
		t.Fatalf("upsert = %d", w.Code)
	}
	w = doJSON(t, r, http.MethodGet, "/api/books/sync/manifest", reg.Token, nil)
	var out manifestListEnvelope
	decodeBody(t, w, &out)
	if len(out.Books) != 2 {
		t.Fatalf("same-fingerprint books were merged: %+v", out.Books)
	}
}

// Legacy uploads (POST /api/books, empty client_book_id) and sync books share
// the table and the manifest feed without breaking each other.
func TestTOLegacyAndSyncCoexist(t *testing.T) {
	r := newTestServer(t)
	_, reg := register(t, r, "alice", "password123")

	// Two legacy uploads: empty client_book_id must not trip the partial
	// unique index.
	for i, name := range []string{"one.txt", "two.txt"} {
		w := uploadBook(t, r, reg.Token, name, fmt.Sprintf("legacy-bytes-%d", i), map[string]string{"title": name})
		if w.Code != http.StatusCreated {
			t.Fatalf("legacy upload %s = %d (body %s)", name, w.Code, w.Body.String())
		}
	}
	syncID := toManifest(t, r, reg.Token, "b-sync", "Synced")

	// Legacy content path still serves bytes after the downloadBook refactor.
	w := doJSON(t, r, http.MethodGet, "/api/books/1/content", reg.Token, nil)
	if w.Code != http.StatusOK || w.Body.String() != "legacy-bytes-0" {
		t.Fatalf("legacy content = %d %q", w.Code, w.Body.String())
	}

	// The manifest feed carries all rows; legacy rows expose an empty
	// clientBookId so the client engine ignores them.
	w = doJSON(t, r, http.MethodGet, "/api/books/sync/manifest", reg.Token, nil)
	var ml manifestListEnvelope
	decodeBody(t, w, &ml)
	if len(ml.Books) != 3 {
		t.Fatalf("manifest list len = %d, want 3", len(ml.Books))
	}
	legacySeen := 0
	for _, b := range ml.Books {
		if b.ClientBookID == "" {
			legacySeen++
		}
	}
	if legacySeen != 2 {
		t.Fatalf("legacy rows in manifest = %d, want 2: %+v", legacySeen, ml.Books)
	}

	// A sync book with no original asset answers 404 on the legacy content
	// endpoint (not a 500 or an empty 200).
	w = doJSON(t, r, http.MethodGet, fmt.Sprintf("/api/books/%d/content", syncID), reg.Token, nil)
	if w.Code != http.StatusNotFound {
		t.Fatalf("content for assetless sync book = %d, want 404", w.Code)
	}
}

// Tombstone visibility in the LEGACY list: ListBooksByUser filters
// deleted_at IS NULL (DO-886 b08182e), and the manifest tombstone also
// drops the book's assets (DO-920 f9fea12), so a soft-deleted book leaves
// GET /api/books and its content is no longer downloadable. This pins the
// post-fix behavior: legacy list hides the tombstoned book while the
// manifest still propagates the deletion to other devices.
func TestTOTombstoneHiddenInLegacyList(t *testing.T) {
	r := newTestServer(t)
	_, reg := register(t, r, "alice", "password123")
	id := toManifest(t, r, reg.Token, "b1", "Doomed")
	uploadAsset(t, r, reg.Token, id, "original", "doomed-bytes")

	w := putManifest(t, r, reg.Token, []manifestInput{{ClientBookID: "b1", Deleted: true}})
	if w.Code != http.StatusOK {
		t.Fatalf("tombstone = %d", w.Code)
	}

	type legacyList struct {
		Books []bookResponse `json:"books"`
	}
	w = doJSON(t, r, http.MethodGet, "/api/books", reg.Token, nil)
	var ll legacyList
	decodeBody(t, w, &ll)
	if len(ll.Books) != 0 {
		t.Fatalf("legacy list still shows tombstoned book? %+v", ll.Books)
	}

	w = doJSON(t, r, http.MethodGet, fmt.Sprintf("/api/books/%d/content", id), reg.Token, nil)
	if w.Code != http.StatusNotFound {
		t.Fatalf("tombstoned content = %d, want 404", w.Code)
	}
}

func TestTOAssetRevisionQueryValidation(t *testing.T) {
	r := newTestServer(t)
	_, reg := register(t, r, "alice", "password123")
	id := toManifest(t, r, reg.Token, "b1", "Book")
	uploadAsset(t, r, reg.Token, id, "original", "v1")

	for _, rev := range []string{"abc", "0", "-3", "1.5", "9999999999999999999999"} {
		w := doJSON(t, r, http.MethodGet, fmt.Sprintf("/api/books/%d/assets/original?revision=%s", id, rev), reg.Token, nil)
		if w.Code != http.StatusBadRequest {
			t.Errorf("revision=%q = %d, want 400", rev, w.Code)
		}
	}
	w := doJSON(t, r, http.MethodGet, fmt.Sprintf("/api/books/%d/assets/original?revision=42", id), reg.Token, nil)
	if w.Code != http.StatusNotFound {
		t.Errorf("revision=42 = %d, want 404", w.Code)
	}
	w = doJSON(t, r, http.MethodGet, fmt.Sprintf("/api/books/%d/assets/not-a-kind", id), reg.Token, nil)
	if w.Code != http.StatusBadRequest {
		t.Errorf("unknown kind download = %d, want 400", w.Code)
	}
}

// Every sync route on a book id that does not exist must be 404.
func TestTOSyncRoutesOnMissingBook(t *testing.T) {
	r := newTestServer(t)
	_, reg := register(t, r, "alice", "password123")
	const missing = 987654

	for _, tc := range []struct {
		method string
		path   string
		body   any
	}{
		{http.MethodGet, fmt.Sprintf("/api/books/%d/state", missing), nil},
		{http.MethodPut, fmt.Sprintf("/api/books/%d/state", missing), map[string]any{
			"settings": map[string]any{}, "readingState": map[string]any{}, "annotations": map[string]any{},
		}},
		{http.MethodPatch, fmt.Sprintf("/api/books/%d/state", missing), map[string]any{"settings": map[string]any{}}},
		{http.MethodGet, fmt.Sprintf("/api/books/%d/assets", missing), nil},
		{http.MethodGet, fmt.Sprintf("/api/books/%d/assets/original", missing), nil},
	} {
		w := doJSON(t, r, tc.method, tc.path, reg.Token, tc.body)
		if w.Code != http.StatusNotFound {
			t.Errorf("%s %s = %d, want 404", tc.method, tc.path, w.Code)
		}
	}
	w := uploadAsset(t, r, reg.Token, missing, "original", "x")
	if w.Code != http.StatusNotFound {
		t.Errorf("asset upload to missing book = %d, want 404", w.Code)
	}
}

func TestTOStateWriteValidation(t *testing.T) {
	r := newTestServer(t)
	_, reg := register(t, r, "alice", "password123")
	id := toManifest(t, r, reg.Token, "b1", "Book")
	path := fmt.Sprintf("/api/books/%d/state", id)

	// PUT requires all three documents.
	w := doJSON(t, r, http.MethodPut, path, reg.Token, map[string]any{
		"settings": map[string]any{"theme": "dark"},
	})
	if w.Code != http.StatusBadRequest {
		t.Errorf("PUT missing fields = %d, want 400", w.Code)
	}
	// PATCH with an empty object has nothing to update.
	w = doJSON(t, r, http.MethodPatch, path, reg.Token, map[string]any{})
	if w.Code != http.StatusBadRequest {
		t.Errorf("PATCH empty = %d, want 400", w.Code)
	}
	// Explicit nulls count as absent.
	w = doJSON(t, r, http.MethodPatch, path, reg.Token, map[string]any{"settings": nil})
	if w.Code != http.StatusBadRequest {
		t.Errorf("PATCH null = %d, want 400", w.Code)
	}

	// Deep/nested content round-trips intact.
	deep := map[string]any{
		"settings":     map[string]any{"ui": map[string]any{"theme": "sepia", "fontSize": 18}},
		"readingState": map[string]any{"page": 12, "bookmarks": []any{map[string]any{"id": "bm1", "updatedAt": 123}}},
		"annotations":  map[string]any{"12": []any{"stroke-a", "stroke-b"}},
	}
	w = doJSON(t, r, http.MethodPut, path, reg.Token, deep)
	if w.Code != http.StatusOK {
		t.Fatalf("PUT deep = %d (body %s)", w.Code, w.Body.String())
	}
	w = doJSON(t, r, http.MethodGet, path, reg.Token, nil)
	var st bookStateResponse
	decodeBody(t, w, &st)
	for _, want := range []string{"sepia", "fontSize", "bm1", "stroke-b"} {
		if !bytes.Contains(w.Body.Bytes(), []byte(want)) {
			t.Errorf("state round-trip lost %q: %s", want, w.Body.String())
		}
	}
	_ = st

	// A state document over the 2MB cap is rejected.
	big := strings.Repeat("x", 2<<20)
	w = doJSON(t, r, http.MethodPut, path, reg.Token, map[string]any{
		"settings":     map[string]any{"blob": big},
		"readingState": map[string]any{},
		"annotations":  map[string]any{},
	})
	if w.Code != http.StatusBadRequest {
		t.Errorf("oversized state = %d, want 400", w.Code)
	}
}

func TestTOManifestShapeValidation(t *testing.T) {
	r := newTestServer(t)
	_, reg := register(t, r, "alice", "password123")

	// Top-level array, wrong-typed books field, and empty object all fail.
	for _, raw := range []string{`[]`, `{"books": {}}`, `{}`, `{"books": "x"}`} {
		req := httptest.NewRequest(http.MethodPut, "/api/books/sync/manifest", strings.NewReader(raw))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+reg.Token)
		w := httptest.NewRecorder()
		r.ServeHTTP(w, req)
		if w.Code != http.StatusBadRequest {
			t.Errorf("body %s = %d, want 400", raw, w.Code)
		}
	}

	// Empty batch is a valid no-op.
	w := putManifest(t, r, reg.Token, []manifestInput{})
	if w.Code != http.StatusOK {
		t.Errorf("empty batch = %d, want 200", w.Code)
	}

	// Whitespace-only and overlong clientBookIds are rejected.
	w = putManifest(t, r, reg.Token, []manifestInput{{ClientBookID: "   "}})
	if w.Code != http.StatusBadRequest {
		t.Errorf("blank clientBookId = %d, want 400", w.Code)
	}
	w = putManifest(t, r, reg.Token, []manifestInput{{ClientBookID: strings.Repeat("b", 201)}})
	if w.Code != http.StatusBadRequest {
		t.Errorf("overlong clientBookId = %d, want 400", w.Code)
	}

	// Batch cap: 501 entries must fail.
	big := make([]manifestInput, 501)
	for i := range big {
		big[i] = manifestInput{ClientBookID: fmt.Sprintf("b%d", i)}
	}
	w = putManifest(t, r, reg.Token, big)
	if w.Code != http.StatusBadRequest {
		t.Errorf("501-entry batch = %d, want 400", w.Code)
	}
}

// Sync API responses must not leak server internals (s3 keys, user ids).
func TestTOResponsesHideStorageInternals(t *testing.T) {
	r := newTestServer(t)
	_, reg := register(t, r, "alice", "password123")
	id := toManifest(t, r, reg.Token, "b1", "Book")
	uploadAsset(t, r, reg.Token, id, "original", "bytes")

	paths := []string{
		"/api/books/sync/manifest",
		"/api/books",
		fmt.Sprintf("/api/books/%d/assets", id),
		fmt.Sprintf("/api/books/%d", id),
	}
	for _, p := range paths {
		w := doJSON(t, r, http.MethodGet, p, reg.Token, nil)
		if w.Code != http.StatusOK {
			t.Fatalf("GET %s = %d", p, w.Code)
		}
		body := w.Body.String()
		for _, leak := range []string{"s3_key", "s3Key", "user_id", "userId", "books/"} {
			if strings.Contains(body, leak) {
				t.Errorf("GET %s leaks %q: %s", p, leak, body)
			}
		}
	}
}

// The headline acceptance path at API level: device 1 pushes a book with
// state and assets; a second device on the same account pulls everything and
// gets byte-identical content back, including via the legacy content route.
func TestTOSecondDeviceRestoresBook(t *testing.T) {
	r := newTestServer(t)
	_, dev1 := register(t, r, "alice", "password123")

	// --- Device 1: push manifest, state, and two asset kinds.
	bookID := toManifest(t, r, dev1.Token, "b-device", "Restore Me")
	state := map[string]any{
		"settings":     map[string]any{"theme": "dark", "margin": 12},
		"readingState": map[string]any{"page": 42, "bookmarks": []any{map[string]any{"id": "bm1", "updatedAt": 999}}},
		"annotations":  map[string]any{"42": []any{"note-1"}},
	}
	if w := doJSON(t, r, http.MethodPut, fmt.Sprintf("/api/books/%d/state", bookID), dev1.Token, state); w.Code != http.StatusOK {
		t.Fatalf("device1 put state = %d", w.Code)
	}
	original := "%PDF-1.7 original-bytes"
	converted := "%PDF-1.7 converted-bytes"
	if w := uploadAsset(t, r, dev1.Token, bookID, "original", original); w.Code != http.StatusCreated {
		t.Fatalf("device1 upload original = %d", w.Code)
	}
	if w := uploadAsset(t, r, dev1.Token, bookID, "converted_pdf", converted); w.Code != http.StatusCreated {
		t.Fatalf("device1 upload converted = %d", w.Code)
	}

	// --- Device 2: same account, fresh login (a genuinely separate token).
	w := doJSON(t, r, http.MethodPost, "/api/auth/login", "", map[string]string{
		"username": "alice", "password": "password123",
	})
	var dev2 authResponse
	decodeBody(t, w, &dev2)
	// NB: a second login within the same token timestamp window can legitimately
	// return the same JWT string; "second device" is the fresh login itself.
	if dev2.Token == "" {
		t.Fatalf("device2 login did not return a token")
	}

	// Pull manifest: book visible with stable id, fingerprint, metadata.
	w = doJSON(t, r, http.MethodGet, "/api/books/sync/manifest", dev2.Token, nil)
	var ml manifestListEnvelope
	decodeBody(t, w, &ml)
	if len(ml.Books) != 1 {
		t.Fatalf("device2 manifest len = %d", len(ml.Books))
	}
	m := ml.Books[0]
	if m.ID != bookID || m.ClientBookID != "b-device" || m.Fingerprint != "fp-b-device" ||
		m.Title != "Restore Me" || m.DeletedAt != nil {
		t.Fatalf("device2 manifest mismatch: %+v", m)
	}

	// Pull state: deep content intact.
	w = doJSON(t, r, http.MethodGet, fmt.Sprintf("/api/books/%d/state", m.ID), dev2.Token, nil)
	if w.Code != http.StatusOK {
		t.Fatalf("device2 get state = %d", w.Code)
	}
	var raw map[string]json.RawMessage
	decodeBody(t, w, &raw)
	for field, want := range map[string]string{
		"settings":     "dark",
		"readingState": "bm1",
		"annotations":  "note-1",
	} {
		if !bytes.Contains(raw[field], []byte(want)) {
			t.Errorf("device2 state %s missing %q: %s", field, want, raw[field])
		}
	}

	// Pull assets: both kinds listed with server-computed sha256, bytes exact.
	w = doJSON(t, r, http.MethodGet, fmt.Sprintf("/api/books/%d/assets", m.ID), dev2.Token, nil)
	var al assetListEnvelope
	decodeBody(t, w, &al)
	if len(al.Assets) != 2 {
		t.Fatalf("device2 assets len = %d", len(al.Assets))
	}
	byKind := map[string]assetResponse{}
	for _, a := range al.Assets {
		byKind[a.Kind] = a
	}
	if byKind["original"].Sha256 != shaHex(original) || byKind["converted_pdf"].Sha256 != shaHex(converted) {
		t.Fatalf("device2 asset sha256 mismatch: %+v", al.Assets)
	}

	w = doJSON(t, r, http.MethodGet, fmt.Sprintf("/api/books/%d/assets/original", m.ID), dev2.Token, nil)
	if w.Code != http.StatusOK || w.Body.String() != original {
		t.Fatalf("device2 download original = %d %q", w.Code, w.Body.String())
	}
	w = doJSON(t, r, http.MethodGet, fmt.Sprintf("/api/books/%d/assets/converted_pdf", m.ID), dev2.Token, nil)
	if w.Code != http.StatusOK || w.Body.String() != converted {
		t.Fatalf("device2 download converted = %d %q", w.Code, w.Body.String())
	}

	// Legacy content route also serves the synced original on device 2.
	w = doJSON(t, r, http.MethodGet, fmt.Sprintf("/api/books/%d/content", m.ID), dev2.Token, nil)
	if w.Code != http.StatusOK || w.Body.String() != original {
		t.Fatalf("device2 content fallback = %d %q", w.Code, w.Body.String())
	}
}
