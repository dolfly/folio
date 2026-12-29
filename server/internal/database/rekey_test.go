package database

import (
	"context"
	"database/sql"
	"io"
	"strconv"
	"strings"
	"sync"
	"testing"

	"github.com/dolfly/folio/server/internal/bookkey"
	"github.com/dolfly/folio/server/internal/storage"
)

// memStore is an in-memory ObjectStore so re-key tests never touch a real S3.
type memStore struct {
	mu      sync.Mutex
	objects map[string]string
}

func newMemStore() *memStore {
	return &memStore{objects: map[string]string{}}
}

func (m *memStore) Put(_ context.Context, key, _ string, r io.Reader) error {
	data, err := io.ReadAll(r)
	if err != nil {
		return err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.objects[key] = string(data)
	return nil
}

func (m *memStore) Get(_ context.Context, key string, w io.Writer) error {
	m.mu.Lock()
	data, ok := m.objects[key]
	m.mu.Unlock()
	if !ok {
		return storage.ErrNotFound
	}
	_, err := io.WriteString(w, data)
	return err
}

func (m *memStore) Delete(_ context.Context, key string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.objects, key)
	return nil
}

func (m *memStore) has(key string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	_, ok := m.objects[key]
	return ok
}

func (m *memStore) get(key string) string {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.objects[key]
}

func openMigrated(t *testing.T) *sql.DB {
	t.Helper()
	db, err := Open(":memory:")
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	t.Cleanup(func() { db.Close() })
	if err := Migrate(db); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	return db
}

// insertUser inserts a user and returns its id.
func insertUser(t *testing.T, db *sql.DB) int64 {
	t.Helper()
	res, err := db.Exec(`INSERT INTO users (username, password_hash) VALUES (?, ?)`, "alice", "x")
	if err != nil {
		t.Fatalf("insert user: %v", err)
	}
	uid, err := res.LastInsertId()
	if err != nil {
		t.Fatalf("user id: %v", err)
	}
	return uid
}

// insertBook inserts a book row with the given object key, returning its id.
func insertBook(t *testing.T, db *sql.DB, uid int64, key, mime string) int64 {
	t.Helper()
	res, err := db.Exec(
		`INSERT INTO books (user_id, title, author, filename, mime_type, size_bytes, s3_key) VALUES (?, '', '', 'x.pdf', ?, 4, ?)`,
		uid, mime, key,
	)
	if err != nil {
		t.Fatalf("insert book: %v", err)
	}
	id, err := res.LastInsertId()
	if err != nil {
		t.Fatalf("book id: %v", err)
	}
	return id
}

func s3KeyOf(t *testing.T, db *sql.DB, bookID int64) string {
	t.Helper()
	var key string
	if err := db.QueryRow(`SELECT s3_key FROM books WHERE id = ?`, bookID).Scan(&key); err != nil {
		t.Fatalf("read s3_key: %v", err)
	}
	return key
}

func TestRekeyBooksMigratesLegacyKey(t *testing.T) {
	db := openMigrated(t)
	store := newMemStore()

	objID := strings.Repeat("ab", 16) // 32 hex chars
	uid := insertUser(t, db)
	legacy := "books/" + strconv.FormatInt(uid, 10) + "/" + objID
	bookID := insertBook(t, db, uid, legacy, "application/pdf")
	store.Put(context.Background(), legacy, "application/pdf", strings.NewReader("book bytes"))

	if err := RekeyBooks(db, store); err != nil {
		t.Fatalf("RekeyBooks: %v", err)
	}

	want := bookkey.ObjectKey(uid, objID)
	if got := s3KeyOf(t, db, bookID); got != want {
		t.Fatalf("s3_key = %q, want %q", got, want)
	}
	if got := store.get(want); got != "book bytes" {
		t.Fatalf("re-keyed object = %q, want %q", got, "book bytes")
	}
	if store.has(legacy) {
		t.Fatalf("legacy object %q still present after migration", legacy)
	}
}

func TestRekeyBooksIdempotent(t *testing.T) {
	db := openMigrated(t)
	store := newMemStore()

	hashed := bookkey.ObjectKey(1, strings.Repeat("ab", 16))
	uid := insertUser(t, db)
	bookID := insertBook(t, db, uid, hashed, "application/pdf")
	store.Put(context.Background(), hashed, "application/pdf", strings.NewReader("bytes"))

	if err := RekeyBooks(db, store); err != nil {
		t.Fatalf("RekeyBooks: %v", err)
	}
	if after := s3KeyOf(t, db, bookID); after != hashed {
		t.Fatalf("idempotency broken: %q → %q", hashed, after)
	}
}

func TestRekeyBooksSkipsMissingObject(t *testing.T) {
	db := openMigrated(t)
	store := newMemStore()

	objID := strings.Repeat("ab", 16)
	uid := insertUser(t, db)
	legacy := "books/" + strconv.FormatInt(uid, 10) + "/" + objID
	bookID := insertBook(t, db, uid, legacy, "application/pdf")
	// No object seeded: the legacy object is missing.

	if err := RekeyBooks(db, store); err != nil {
		t.Fatalf("RekeyBooks should not fail on a missing object: %v", err)
	}
	// The book stays on its legacy key, never rewritten to a key with no bytes.
	if got := s3KeyOf(t, db, bookID); got != legacy {
		t.Fatalf("s3_key = %q, want untouched %q", got, legacy)
	}
}

func TestRekeyBooksSkipsAlreadyHashed(t *testing.T) {
	db := openMigrated(t)
	store := newMemStore()

	hashed := bookkey.ObjectKey(5, strings.Repeat("cd", 16))
	uid := insertUser(t, db)
	bookID := insertBook(t, db, uid, hashed, "application/pdf")
	store.Put(context.Background(), hashed, "application/pdf", strings.NewReader("bytes"))

	if err := RekeyBooks(db, store); err != nil {
		t.Fatalf("RekeyBooks: %v", err)
	}
	if got := s3KeyOf(t, db, bookID); got != hashed {
		t.Fatalf("s3_key = %q, want %q", got, hashed)
	}
	if store.get(hashed) != "bytes" {
		t.Fatalf("hashed object was altered")
	}
}

func TestRekeyBooksNilStore(t *testing.T) {
	db := openMigrated(t)
	if err := RekeyBooks(db, nil); err == nil {
		t.Fatal("RekeyBooks(nil store) = nil, want error")
	}
}
