package api

import (
	"bytes"
	"context"
	"errors"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"

	"github.com/dolfly/folio/server/internal/storage"
)

// fakeObjectStore is an in-memory ObjectStore so handler tests never touch a
// real S3 bucket.
type fakeObjectStore struct {
	mu      sync.Mutex
	objects map[string]fakeObject
}

type fakeObject struct {
	contentType string
	data        []byte
}

func newFakeObjectStore() *fakeObjectStore {
	return &fakeObjectStore{objects: map[string]fakeObject{}}
}

func (f *fakeObjectStore) Put(_ context.Context, key, contentType string, r io.Reader) error {
	data, err := io.ReadAll(r)
	if err != nil {
		return err
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.objects[key] = fakeObject{contentType: contentType, data: data}
	return nil
}

func (f *fakeObjectStore) Get(_ context.Context, key string, w io.Writer) error {
	f.mu.Lock()
	obj, ok := f.objects[key]
	f.mu.Unlock()
	if !ok {
		return storage.ErrNotFound
	}
	_, err := w.Write(obj.data)
	return err
}

func (f *fakeObjectStore) Delete(_ context.Context, key string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.objects, key)
	return nil
}

func (f *fakeObjectStore) object(key string) ([]byte, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	obj, ok := f.objects[key]
	return obj.data, ok
}

func (f *fakeObjectStore) count() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.objects)
}

// failingDeleteStore wraps a fakeObjectStore whose Delete always fails, so a
// test can assert the best-effort asset-cleanup path: an S3 delete failure is
// logged and skipped, never a 500, and never blocks the DB row cleanup.
type failingDeleteStore struct {
	*fakeObjectStore
}

func (f *failingDeleteStore) Delete(_ context.Context, _ string) error {
	return errors.New("s3 delete failed")
}

// uploadBook posts a book file (multipart) as the given user and returns the
// response recorder plus the parsed bookResponse.
func uploadBook(t *testing.T, r http.Handler, token, filename, content string, fields map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	fw, err := mw.CreateFormFile("file", filename)
	if err != nil {
		t.Fatalf("create form file: %v", err)
	}
	if _, err := fw.Write([]byte(content)); err != nil {
		t.Fatalf("write form file: %v", err)
	}
	for k, v := range fields {
		if err := mw.WriteField(k, v); err != nil {
			t.Fatalf("write field %s: %v", k, err)
		}
	}
	if err := mw.Close(); err != nil {
		t.Fatalf("close multipart: %v", err)
	}

	req := httptest.NewRequest(http.MethodPost, "/api/books", &body)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)
	return w
}

type bookEnvelope struct {
	Book bookResponse `json:"book"`
}

func TestUploadBookRoundTrip(t *testing.T) {
	r := newTestServer(t)
	_, reg := register(t, r, "alice", "password123")

	const content = "a sample book body for round-trip"
	w := uploadBook(t, r, reg.Token, "sample.pdf", content, map[string]string{
		"title":  "The Sample",
		"author": "A. Author",
	})
	if w.Code != http.StatusCreated {
		t.Fatalf("upload = %d, body %s", w.Code, w.Body.String())
	}
	var env bookEnvelope
	decodeBody(t, w, &env)
	if env.Book.ID == 0 {
		t.Fatal("book.ID is zero")
	}
	if env.Book.Title != "The Sample" || env.Book.Author != "A. Author" {
		t.Fatalf("metadata = %+v", env.Book)
	}
	if env.Book.SizeBytes != int64(len(content)) {
		t.Fatalf("sizeBytes = %d, want %d", env.Book.SizeBytes, len(content))
	}

	// Download and confirm the bytes are identical.
	w = doJSON(t, r, http.MethodGet, "/api/books/"+itoa(env.Book.ID)+"/content", reg.Token, nil)
	if w.Code != http.StatusOK {
		t.Fatalf("download = %d, body %s", w.Code, w.Body.String())
	}
	if w.Body.String() != content {
		t.Fatalf("download body = %q, want %q", w.Body.String(), content)
	}
}

func TestUploadRequiresAuth(t *testing.T) {
	r := newTestServer(t)
	w := uploadBook(t, r, "", "x.pdf", "data", nil)
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("upload without token = %d, want 401", w.Code)
	}
}

func TestUploadRequiresFile(t *testing.T) {
	r := newTestServer(t)
	_, reg := register(t, r, "alice", "password123")

	req := httptest.NewRequest(http.MethodPost, "/api/books", strings.NewReader("no file"))
	req.Header.Set("Authorization", "Bearer "+reg.Token)
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("upload without file = %d, want 400 (body %s)", w.Code, w.Body.String())
	}
}

func TestListBooksScopedToUser(t *testing.T) {
	r := newTestServer(t)
	_, alice := register(t, r, "alice", "password123")
	_, bob := register(t, r, "bob", "password123")

	if w := uploadBook(t, r, alice.Token, "a.pdf", "aaa", map[string]string{"title": "Alice's"}); w.Code != http.StatusCreated {
		t.Fatalf("alice upload = %d", w.Code)
	}
	if w := uploadBook(t, r, bob.Token, "b.pdf", "bbb", map[string]string{"title": "Bob's"}); w.Code != http.StatusCreated {
		t.Fatalf("bob upload = %d", w.Code)
	}

	var aliceList struct {
		Books []bookResponse `json:"books"`
	}
	w := doJSON(t, r, http.MethodGet, "/api/books", alice.Token, nil)
	if w.Code != http.StatusOK {
		t.Fatalf("alice list = %d", w.Code)
	}
	decodeBody(t, w, &aliceList)
	if len(aliceList.Books) != 1 || aliceList.Books[0].Title != "Alice's" {
		t.Fatalf("alice books = %+v, want only her own", aliceList.Books)
	}
}

func TestBookPermissionIsolation(t *testing.T) {
	r := newTestServer(t)
	_, alice := register(t, r, "alice", "password123")
	_, bob := register(t, r, "bob", "password123")

	w := uploadBook(t, r, alice.Token, "a.pdf", "alice's bytes", map[string]string{"title": "Alice's"})
	if w.Code != http.StatusCreated {
		t.Fatalf("upload = %d", w.Code)
	}
	var env bookEnvelope
	decodeBody(t, w, &env)
	id := itoa(env.Book.ID)

	// Bob cannot see, read, update, or delete Alice's book: every route reads
	// as 404 so he cannot even confirm the book exists.
	for _, tc := range []struct {
		method, path string
	}{
		{http.MethodGet, "/api/books/" + id},
		{http.MethodGet, "/api/books/" + id + "/content"},
		{http.MethodPatch, "/api/books/" + id},
		{http.MethodDelete, "/api/books/" + id},
	} {
		var body any
		if tc.method == http.MethodPatch {
			body = map[string]string{"title": "hijacked"}
		}
		w := doJSON(t, r, tc.method, tc.path, bob.Token, body)
		if w.Code != http.StatusNotFound {
			t.Errorf("%s %s as bob = %d, want 404", tc.method, tc.path, w.Code)
		}
	}

	// Alice still has it.
	w = doJSON(t, r, http.MethodGet, "/api/books/"+id, alice.Token, nil)
	if w.Code != http.StatusOK {
		t.Fatalf("alice get own book = %d", w.Code)
	}
}

func TestUpdateBookMetadataSyncs(t *testing.T) {
	r := newTestServer(t)
	_, reg := register(t, r, "alice", "password123")

	w := uploadBook(t, r, reg.Token, "a.pdf", "data", map[string]string{"title": "Old", "author": "Old Author"})
	var env bookEnvelope
	decodeBody(t, w, &env)
	id := itoa(env.Book.ID)

	// Partial update of title only keeps author.
	w = doJSON(t, r, http.MethodPatch, "/api/books/"+id, reg.Token, map[string]string{"title": "New Title"})
	if w.Code != http.StatusOK {
		t.Fatalf("patch = %d (body %s)", w.Code, w.Body.String())
	}
	var updated bookEnvelope
	decodeBody(t, w, &updated)
	if updated.Book.Title != "New Title" || updated.Book.Author != "Old Author" {
		t.Fatalf("after patch = %+v", updated.Book)
	}

	// A fresh login (another device) reads back the same metadata.
	w = doJSON(t, r, http.MethodPost, "/api/auth/login", "", map[string]string{
		"username": "alice", "password": "password123",
	})
	var login authResponse
	decodeBody(t, w, &login)

	w = doJSON(t, r, http.MethodGet, "/api/books/"+id, login.Token, nil)
	var got bookEnvelope
	decodeBody(t, w, &got)
	if got.Book.Title != "New Title" {
		t.Fatalf("title after re-login = %q, want New Title", got.Book.Title)
	}
}

func TestDeleteBook(t *testing.T) {
	r := newTestServer(t)
	_, reg := register(t, r, "alice", "password123")

	w := uploadBook(t, r, reg.Token, "a.pdf", "bytes", nil)
	var env bookEnvelope
	decodeBody(t, w, &env)
	id := itoa(env.Book.ID)

	w = doJSON(t, r, http.MethodDelete, "/api/books/"+id, reg.Token, nil)
	if w.Code != http.StatusNoContent {
		t.Fatalf("delete = %d (body %s)", w.Code, w.Body.String())
	}

	w = doJSON(t, r, http.MethodGet, "/api/books/"+id, reg.Token, nil)
	if w.Code != http.StatusNotFound {
		t.Fatalf("get after delete = %d, want 404", w.Code)
	}
}

func TestDeleteLegacyBookCleansAssets(t *testing.T) {
	r, objects := newTestServerWithStore(t)
	_, reg := register(t, r, "alice", "password123")

	// A legacy upload stores bytes under book.S3Key; give it an asset too so the
	// delete must clean both the original object and every asset object.
	w := uploadBook(t, r, reg.Token, "legacy.pdf", "legacy bytes", nil)
	var env bookEnvelope
	decodeBody(t, w, &env)
	id := env.Book.ID

	uploadAsset(t, r, reg.Token, id, "cover", "cover-bytes")
	if objects.count() != 2 {
		t.Fatalf("objects before delete = %d, want 2", objects.count())
	}

	w = doJSON(t, r, http.MethodDelete, "/api/books/"+itoa(id), reg.Token, nil)
	if w.Code != http.StatusNoContent {
		t.Fatalf("delete legacy book = %d (body %s)", w.Code, w.Body.String())
	}

	// The hard delete cascades book_assets rows, and both the original object
	// and the asset object are gone.
	if objects.count() != 0 {
		t.Fatalf("objects after delete = %d, want 0", objects.count())
	}
	w = doJSON(t, r, http.MethodGet, "/api/books/"+itoa(id), reg.Token, nil)
	if w.Code != http.StatusNotFound {
		t.Fatalf("get after delete = %d, want 404", w.Code)
	}
}

func TestUpdateBookRejectsEmptyPatch(t *testing.T) {
	r := newTestServer(t)
	_, reg := register(t, r, "alice", "password123")

	w := uploadBook(t, r, reg.Token, "a.pdf", "data", nil)
	var env bookEnvelope
	decodeBody(t, w, &env)

	w = doJSON(t, r, http.MethodPatch, "/api/books/"+itoa(env.Book.ID), reg.Token, map[string]string{})
	if w.Code != http.StatusBadRequest {
		t.Fatalf("empty patch = %d, want 400 (body %s)", w.Code, w.Body.String())
	}
}

// itoa keeps book ids in request paths without importing strconv everywhere.
func itoa(n int64) string {
	return strconv.FormatInt(n, 10)
}
