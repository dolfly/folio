package api

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"
)

// uploadAsset posts asset bytes (multipart) as the given user.
func uploadAsset(t *testing.T, r http.Handler, token string, bookID int64, kind, content string) *httptest.ResponseRecorder {
	t.Helper()
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	fw, err := mw.CreateFormFile("file", kind)
	if err != nil {
		t.Fatalf("create form file: %v", err)
	}
	if _, err := fw.Write([]byte(content)); err != nil {
		t.Fatalf("write form file: %v", err)
	}
	if err := mw.Close(); err != nil {
		t.Fatalf("close multipart: %v", err)
	}
	req := httptest.NewRequest(http.MethodPut, fmt.Sprintf("/api/books/%d/assets/%s", bookID, kind), &body)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)
	return w
}

func shaHex(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

type manifestListEnvelope struct {
	Books []manifestResponse `json:"books"`
}

type assetEnvelope struct {
	Asset assetResponse `json:"asset"`
}

type assetListEnvelope struct {
	Assets []assetResponse `json:"assets"`
}

// putManifest upserts one or more manifests and returns the recorder.
func putManifest(t *testing.T, r *gin.Engine, token string, books []manifestInput) *httptest.ResponseRecorder {
	t.Helper()
	return doJSON(t, r, http.MethodPut, "/api/books/sync/manifest", token, map[string]any{"books": books})
}

func TestManifestUpsertIdempotent(t *testing.T) {
	r := newTestServer(t)
	_, reg := register(t, r, "alice", "password123")

	first := []manifestInput{{
		ClientBookID: "b1700000000000abc",
		Fingerprint:  "fp-1",
		Title:        "First",
		Author:       "A",
		Filename:     "a.pdf",
		MimeType:     "application/pdf",
		SizeBytes:    10,
		Source:       "pdf",
	}}
	w := putManifest(t, r, reg.Token, first)
	if w.Code != http.StatusOK {
		t.Fatalf("put manifest = %d (body %s)", w.Code, w.Body.String())
	}
	var out manifestListEnvelope
	decodeBody(t, w, &out)
	if len(out.Books) != 1 || out.Books[0].ID == 0 {
		t.Fatalf("manifest upsert = %+v", out.Books)
	}
	id := out.Books[0].ID

	// Same clientBookId again: idempotent, updates metadata, keeps the row id.
	second := []manifestInput{{
		ClientBookID: "b1700000000000abc",
		Fingerprint:  "fp-2",
		Title:        "Second",
		Author:       "B",
		Filename:     "a.pdf",
		MimeType:     "application/pdf",
		SizeBytes:    20,
		Source:       "pdf",
	}}
	w = putManifest(t, r, reg.Token, second)
	decodeBody(t, w, &out)
	if len(out.Books) != 1 || out.Books[0].ID != id {
		t.Fatalf("idempotent upsert created a new row: %+v", out.Books)
	}
	if out.Books[0].Title != "Second" || out.Books[0].Fingerprint != "fp-2" {
		t.Fatalf("upsert did not update metadata: %+v", out.Books[0])
	}

	// List returns exactly one manifest.
	w = doJSON(t, r, http.MethodGet, "/api/books/sync/manifest", reg.Token, nil)
	decodeBody(t, w, &out)
	if len(out.Books) != 1 {
		t.Fatalf("manifest list len = %d, want 1", len(out.Books))
	}
}

func TestManifestSoftDeleteTombstoneSurvives(t *testing.T) {
	r := newTestServer(t)
	_, reg := register(t, r, "alice", "password123")

	if w := putManifest(t, r, reg.Token, []manifestInput{{ClientBookID: "b1", Title: "Book"}}); w.Code != http.StatusOK {
		t.Fatalf("upsert = %d (body %s)", w.Code, w.Body.String())
	}

	// Delete: tombstone lands.
	w := putManifest(t, r, reg.Token, []manifestInput{{ClientBookID: "b1", Deleted: true}})
	var out manifestListEnvelope
	decodeBody(t, w, &out)
	if len(out.Books) != 1 || out.Books[0].DeletedAt == nil {
		t.Fatalf("soft delete did not tombstone: %+v", out.Books)
	}

	// A stale device re-upserting the same book must not resurrect it.
	w = putManifest(t, r, reg.Token, []manifestInput{{ClientBookID: "b1", Title: "Zombie"}})
	decodeBody(t, w, &out)
	if len(out.Books) != 1 || out.Books[0].DeletedAt == nil {
		t.Fatalf("re-upsert resurrected a tombstoned book: %+v", out.Books)
	}

	// The tombstone is visible in a fresh list (what another device pulls).
	w = doJSON(t, r, http.MethodGet, "/api/books/sync/manifest", reg.Token, nil)
	decodeBody(t, w, &out)
	if len(out.Books) != 1 || out.Books[0].DeletedAt == nil {
		t.Fatalf("tombstone not visible in list: %+v", out.Books)
	}
}

func TestManifestSoftDeleteCleansAssets(t *testing.T) {
	r, objects := newTestServerWithStore(t)
	_, reg := register(t, r, "alice", "password123")

	w := putManifest(t, r, reg.Token, []manifestInput{{ClientBookID: "b1", Title: "Book"}})
	var ml manifestListEnvelope
	decodeBody(t, w, &ml)
	id := ml.Books[0].ID

	// Two asset revisions so the cleanup must drop every stored object.
	uploadAsset(t, r, reg.Token, id, "original", "one")
	uploadAsset(t, r, reg.Token, id, "cover", "cover-bytes")
	if objects.count() != 2 {
		t.Fatalf("objects before delete = %d, want 2", objects.count())
	}

	// Soft delete via the manifest.
	w = putManifest(t, r, reg.Token, []manifestInput{{ClientBookID: "b1", Deleted: true}})
	decodeBody(t, w, &ml)
	if len(ml.Books) != 1 || ml.Books[0].DeletedAt == nil {
		t.Fatalf("soft delete did not tombstone: %+v", ml.Books)
	}

	// book_assets rows are gone.
	w = doJSON(t, r, http.MethodGet, fmt.Sprintf("/api/books/%d/assets", id), reg.Token, nil)
	var al assetListEnvelope
	decodeBody(t, w, &al)
	if len(al.Assets) != 0 {
		t.Fatalf("asset list after soft delete = %+v, want empty", al.Assets)
	}

	// The stored objects are gone too.
	if objects.count() != 0 {
		t.Fatalf("objects after soft delete = %d, want 0", objects.count())
	}

	// Repeating the delete is idempotent: no error, nothing resurrected.
	w = putManifest(t, r, reg.Token, []manifestInput{{ClientBookID: "b1", Deleted: true}})
	if w.Code != http.StatusOK {
		t.Fatalf("repeat soft delete = %d (body %s), want 200", w.Code, w.Body.String())
	}
}

// A failed S3 object delete during a soft delete must not block the tombstone
// or the book_assets row cleanup: the handler still answers 200, the tombstone
// lands, and the asset rows are gone. The one blob that failed to delete is
// orphaned by design (logged and skipped), never turned into a 500.
func TestManifestSoftDeleteS3FailureStillCleansRows(t *testing.T) {
	objects := &failingDeleteStore{fakeObjectStore: newFakeObjectStore()}
	r := newTestServerWithObjectStore(t, objects)

	_, reg := register(t, r, "alice", "password123")
	w := putManifest(t, r, reg.Token, []manifestInput{{ClientBookID: "b1", Title: "Book"}})
	var ml manifestListEnvelope
	decodeBody(t, w, &ml)
	id := ml.Books[0].ID

	uploadAsset(t, r, reg.Token, id, "original", "doomed-bytes")
	if objects.count() != 1 {
		t.Fatalf("objects before delete = %d, want 1", objects.count())
	}

	// Soft delete: the S3 Delete fails, but the handler must still succeed.
	w = putManifest(t, r, reg.Token, []manifestInput{{ClientBookID: "b1", Deleted: true}})
	if w.Code != http.StatusOK {
		t.Fatalf("soft delete with failing S3 = %d (body %s), want 200", w.Code, w.Body.String())
	}
	decodeBody(t, w, &ml)
	if len(ml.Books) != 1 || ml.Books[0].DeletedAt == nil {
		t.Fatalf("soft delete did not tombstone: %+v", ml.Books)
	}

	// book_assets rows are gone even though the S3 Delete failed.
	w = doJSON(t, r, http.MethodGet, fmt.Sprintf("/api/books/%d/assets", id), reg.Token, nil)
	var al assetListEnvelope
	decodeBody(t, w, &al)
	if len(al.Assets) != 0 {
		t.Fatalf("asset list after soft delete with failing S3 = %+v, want empty", al.Assets)
	}

	// The failed blob is orphaned by design (log + skip), not silently left
	// with a row still pointing at it.
	if objects.count() != 1 {
		t.Fatalf("objects after soft delete with failing S3 = %d, want 1 (orphaned blob)", objects.count())
	}
}

func TestManifestValidation(t *testing.T) {
	r := newTestServer(t)
	_, reg := register(t, r, "alice", "password123")

	// Missing clientBookId.
	w := putManifest(t, r, reg.Token, []manifestInput{{Title: "No id"}})
	if w.Code != http.StatusBadRequest {
		t.Fatalf("missing clientBookId = %d, want 400", w.Code)
	}
	// Negative size.
	w = putManifest(t, r, reg.Token, []manifestInput{{ClientBookID: "b1", SizeBytes: -1}})
	if w.Code != http.StatusBadRequest {
		t.Fatalf("negative size = %d, want 400", w.Code)
	}
}

func TestBookStateRoundTrip(t *testing.T) {
	r := newTestServer(t)
	_, reg := register(t, r, "alice", "password123")

	w := putManifest(t, r, reg.Token, []manifestInput{{ClientBookID: "b1", Title: "Book"}})
	var ml manifestListEnvelope
	decodeBody(t, w, &ml)
	id := ml.Books[0].ID

	// Empty before first write.
	w = doJSON(t, r, http.MethodGet, fmt.Sprintf("/api/books/%d/state", id), reg.Token, nil)
	if w.Code != http.StatusOK {
		t.Fatalf("get state = %d", w.Code)
	}
	var st bookStateResponse
	decodeBody(t, w, &st)
	if string(st.Settings) != "{}" || string(st.Annotations) != "{}" {
		t.Fatalf("empty state = %+v", st)
	}

	// Full PUT.
	w = doJSON(t, r, http.MethodPut, fmt.Sprintf("/api/books/%d/state", id), reg.Token, map[string]any{
		"settings":     map[string]any{"theme": "sepia"},
		"readingState": map[string]any{"page": 3},
		"annotations":  map[string]any{"3": []any{"mark-a"}},
	})
	if w.Code != http.StatusOK {
		t.Fatalf("put state = %d (body %s)", w.Code, w.Body.String())
	}
	decodeBody(t, w, &st)
	if !bytes.Contains(st.Settings, []byte("sepia")) || !bytes.Contains(st.ReadingState, []byte("3")) {
		t.Fatalf("put state not stored: %+v", st)
	}

	// Partial PATCH leaves the others untouched.
	w = doJSON(t, r, http.MethodPatch, fmt.Sprintf("/api/books/%d/state", id), reg.Token, map[string]any{
		"readingState": map[string]any{"page": 9},
	})
	if w.Code != http.StatusOK {
		t.Fatalf("patch state = %d (body %s)", w.Code, w.Body.String())
	}
	decodeBody(t, w, &st)
	if !bytes.Contains(st.ReadingState, []byte("9")) || !bytes.Contains(st.Settings, []byte("sepia")) {
		t.Fatalf("patch did not merge: %+v", st)
	}
}

func TestBookStateRejectsNonObject(t *testing.T) {
	r := newTestServer(t)
	_, reg := register(t, r, "alice", "password123")
	w := putManifest(t, r, reg.Token, []manifestInput{{ClientBookID: "b1", Title: "Book"}})
	var ml manifestListEnvelope
	decodeBody(t, w, &ml)
	id := ml.Books[0].ID

	w = doJSON(t, r, http.MethodPut, fmt.Sprintf("/api/books/%d/state", id), reg.Token, map[string]any{
		"settings":     []any{"not", "an", "object"},
		"readingState": map[string]any{"page": 1},
		"annotations":  map[string]any{},
	})
	if w.Code != http.StatusBadRequest {
		t.Fatalf("non-object state = %d, want 400", w.Code)
	}
}

func TestAssetRoundTripAndRevision(t *testing.T) {
	r := newTestServer(t)
	_, reg := register(t, r, "alice", "password123")

	w := putManifest(t, r, reg.Token, []manifestInput{{ClientBookID: "b1", Title: "Book", Filename: "book.pdf"}})
	var ml manifestListEnvelope
	decodeBody(t, w, &ml)
	id := ml.Books[0].ID

	// First revision.
	w = uploadAsset(t, r, reg.Token, id, "original", "hello")
	if w.Code != http.StatusCreated {
		t.Fatalf("upload asset = %d (body %s)", w.Code, w.Body.String())
	}
	var ae assetEnvelope
	decodeBody(t, w, &ae)
	if ae.Asset.Revision != 1 || ae.Asset.Sha256 != shaHex("hello") || ae.Asset.SizeBytes != 5 {
		t.Fatalf("asset meta = %+v", ae.Asset)
	}

	// Second revision of the same kind.
	w = uploadAsset(t, r, reg.Token, id, "original", "hello world")
	decodeBody(t, w, &ae)
	if ae.Asset.Revision != 2 || ae.Asset.Sha256 != shaHex("hello world") {
		t.Fatalf("second revision = %+v", ae.Asset)
	}

	// List shows both, newest first.
	w = doJSON(t, r, http.MethodGet, fmt.Sprintf("/api/books/%d/assets", id), reg.Token, nil)
	var al assetListEnvelope
	decodeBody(t, w, &al)
	if len(al.Assets) != 2 || al.Assets[0].Revision != 2 {
		t.Fatalf("asset list = %+v", al.Assets)
	}

	// Download latest and a pinned revision.
	for _, tc := range []struct {
		path string
		want string
	}{
		{fmt.Sprintf("/api/books/%d/assets/original", id), "hello world"},
		{fmt.Sprintf("/api/books/%d/assets/original?revision=1", id), "hello"},
	} {
		w = doJSON(t, r, http.MethodGet, tc.path, reg.Token, nil)
		if w.Code != http.StatusOK {
			t.Fatalf("download %s = %d (body %s)", tc.path, w.Code, w.Body.String())
		}
		if w.Body.String() != tc.want {
			t.Fatalf("download %s = %q, want %q", tc.path, w.Body.String(), tc.want)
		}
	}

	// The legacy content endpoint falls back to the original asset.
	w = doJSON(t, r, http.MethodGet, fmt.Sprintf("/api/books/%d/content", id), reg.Token, nil)
	if w.Code != http.StatusOK || w.Body.String() != "hello world" {
		t.Fatalf("content fallback = %d %q", w.Code, w.Body.String())
	}
}

func TestAssetUnknownKindRejected(t *testing.T) {
	r := newTestServer(t)
	_, reg := register(t, r, "alice", "password123")
	w := putManifest(t, r, reg.Token, []manifestInput{{ClientBookID: "b1", Title: "Book"}})
	var ml manifestListEnvelope
	decodeBody(t, w, &ml)
	id := ml.Books[0].ID

	w = uploadAsset(t, r, reg.Token, id, "not-a-kind", "x")
	if w.Code != http.StatusBadRequest {
		t.Fatalf("unknown kind = %d, want 400", w.Code)
	}
}

func TestSyncEndpointsOwnershipIsolation(t *testing.T) {
	r := newTestServer(t)
	_, alice := register(t, r, "alice", "password123")
	_, bob := register(t, r, "bob", "password123")

	w := putManifest(t, r, alice.Token, []manifestInput{{ClientBookID: "b1", Title: "Alice book"}})
	var ml manifestListEnvelope
	decodeBody(t, w, &ml)
	id := ml.Books[0].ID
	uploadAsset(t, r, alice.Token, id, "cover", "cover-bytes")

	// Bob must see 404 (not 403) for every book/state/asset path.
	for _, path := range []string{
		fmt.Sprintf("/api/books/%d", id),
		fmt.Sprintf("/api/books/%d/state", id),
		fmt.Sprintf("/api/books/%d/assets", id),
		fmt.Sprintf("/api/books/%d/assets/cover", id),
		fmt.Sprintf("/api/books/%d/content", id),
	} {
		w = doJSON(t, r, http.MethodGet, path, bob.Token, nil)
		if w.Code != http.StatusNotFound {
			t.Errorf("bob GET %s = %d, want 404", path, w.Code)
		}
	}

	// Bob's manifest list is empty (does not leak Alice's book).
	w = doJSON(t, r, http.MethodGet, "/api/books/sync/manifest", bob.Token, nil)
	var bl manifestListEnvelope
	decodeBody(t, w, &bl)
	if len(bl.Books) != 0 {
		t.Fatalf("bob manifest list leaked alice's books: %+v", bl.Books)
	}
}

func TestDeleteSyncBookTombstonesAndCleansAssets(t *testing.T) {
	r, objects := newTestServerWithStore(t)
	_, reg := register(t, r, "alice", "password123")

	// A sync-created book via the manifest, with an `original` asset (its bytes
	// live under book_assets, s3_key on the row is empty).
	w := putManifest(t, r, reg.Token, []manifestInput{{
		ClientBookID: "b1700000000000xyz",
		Fingerprint:  "fp-xyz",
		Title:        "Synced Book",
		Filename:     "a.pdf",
		MimeType:     "application/pdf",
		SizeBytes:    4,
		Source:       "pdf",
	}})
	var ml manifestListEnvelope
	decodeBody(t, w, &ml)
	if len(ml.Books) != 1 {
		t.Fatalf("manifest upsert = %+v", ml.Books)
	}
	id := ml.Books[0].ID

	if w := uploadAsset(t, r, reg.Token, id, "original", "data"); w.Code != http.StatusCreated {
		t.Fatalf("upload asset = %d (body %s)", w.Code, w.Body.String())
	}
	if objects.count() != 1 {
		t.Fatalf("objects before delete = %d, want 1", objects.count())
	}

	// Deleting a sync book must succeed (204), not 500 on the empty s3_key.
	w = doJSON(t, r, http.MethodDelete, "/api/books/"+itoa(id), reg.Token, nil)
	if w.Code != http.StatusNoContent {
		t.Fatalf("delete sync book = %d (body %s)", w.Code, w.Body.String())
	}

	// It disappears from the legacy list.
	w = doJSON(t, r, http.MethodGet, "/api/books", reg.Token, nil)
	var list struct {
		Books []bookResponse `json:"books"`
	}
	decodeBody(t, w, &list)
	if len(list.Books) != 0 {
		t.Fatalf("legacy list after sync delete = %+v, want empty", list.Books)
	}

	// The manifest still carries the tombstone so other devices remove it too.
	w = doJSON(t, r, http.MethodGet, "/api/books/sync/manifest", reg.Token, nil)
	decodeBody(t, w, &ml)
	if len(ml.Books) != 1 || ml.Books[0].DeletedAt == nil {
		t.Fatalf("manifest after delete = %+v, want tombstone", ml.Books)
	}

	// The asset bytes were removed, and so were the book_assets rows.
	w = doJSON(t, r, http.MethodGet, fmt.Sprintf("/api/books/%d/assets/original", id), reg.Token, nil)
	if w.Code != http.StatusNotFound {
		t.Fatalf("asset after delete = %d, want 404 (object cleaned up)", w.Code)
	}
	w = doJSON(t, r, http.MethodGet, fmt.Sprintf("/api/books/%d/assets", id), reg.Token, nil)
	var al assetListEnvelope
	decodeBody(t, w, &al)
	if len(al.Assets) != 0 {
		t.Fatalf("asset list after sync delete = %+v, want empty", al.Assets)
	}
	if objects.count() != 0 {
		t.Fatalf("objects after sync delete = %d, want 0", objects.count())
	}
}
