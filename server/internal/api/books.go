package api

import (
	"database/sql"
	"errors"
	"fmt"
	"io"
	"log"
	"mime/multipart"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/dolfly/folio/server/internal/auth"
	"github.com/dolfly/folio/server/internal/bookkey"
	"github.com/dolfly/folio/server/internal/storage"
	"github.com/dolfly/folio/server/internal/store"
)

// Book object keys live under `books/<sha256(userID:objectID)>`; see the
// bookkey package for the derivation and the legacy-key migration.

// maxBookMetaLen caps title/author so a client cannot grow the metadata row
// without bound.
const maxBookMetaLen = 2000

// bookResponse is the book shape exposed to clients. It deliberately omits
// s3_key and user_id, which are server internals.
type bookResponse struct {
	ID        int64  `json:"id"`
	Title     string `json:"title"`
	Author    string `json:"author"`
	Filename  string `json:"filename"`
	MimeType  string `json:"mimeType"`
	SizeBytes int64  `json:"sizeBytes"`
	CreatedAt string `json:"createdAt"`
	UpdatedAt string `json:"updatedAt"`
}

func publicBook(b store.Book) bookResponse {
	return bookResponse{
		ID:        b.ID,
		Title:     b.Title,
		Author:    b.Author,
		Filename:  b.Filename,
		MimeType:  b.MimeType,
		SizeBytes: b.SizeBytes,
		CreatedAt: b.CreatedAt,
		UpdatedAt: b.UpdatedAt,
	}
}

// createBook uploads a book file to S3 and records its metadata.
//
//	POST /api/books  (multipart/form-data: file (required), title?, author?)
func (s *Server) createBook(c *gin.Context) {
	userID, ok := auth.UserID(c)
	if !ok {
		writeError(c, http.StatusUnauthorized, "unauthorized", "missing or invalid token")
		return
	}

	fileHeader, err := c.FormFile("file")
	if err != nil {
		writeError(c, http.StatusBadRequest, "invalid_request", "a 'file' form field is required")
		return
	}
	file, err := fileHeader.Open()
	if err != nil {
		writeError(c, http.StatusInternalServerError, "internal", "failed to read upload")
		return
	}
	defer file.Close()

	contentType := sniffContentType(file, fileHeader.Header.Get("Content-Type"))
	key, err := bookkey.NewKey(userID)
	if err != nil {
		writeError(c, http.StatusInternalServerError, "internal", "failed to allocate storage key")
		return
	}

	if err := s.objects.Put(c.Request.Context(), key, contentType, file); err != nil {
		writeError(c, http.StatusInternalServerError, "internal", "failed to store book file")
		return
	}

	title, err := metaField(c.PostForm("title"))
	if err != nil {
		_ = s.objects.Delete(c.Request.Context(), key)
		writeError(c, http.StatusBadRequest, "invalid_request", err.Error())
		return
	}
	author, err := metaField(c.PostForm("author"))
	if err != nil {
		_ = s.objects.Delete(c.Request.Context(), key)
		writeError(c, http.StatusBadRequest, "invalid_request", err.Error())
		return
	}

	book, err := s.store.CreateBook(c.Request.Context(), store.CreateBookParams{
		UserID:    userID,
		Title:     title,
		Author:    author,
		Filename:  fileHeader.Filename,
		MimeType:  contentType,
		SizeBytes: fileHeader.Size,
		S3Key:     key,
	})
	if err != nil {
		// The file is already in S3 but the row did not land: drop the
		// orphan object best-effort so a retry uploads cleanly.
		_ = s.objects.Delete(c.Request.Context(), key)
		writeError(c, http.StatusInternalServerError, "internal", "failed to save book metadata")
		return
	}

	c.JSON(http.StatusCreated, gin.H{"book": publicBook(book)})
}

// listBooks returns the caller's books, newest first.
//
//	GET /api/books
func (s *Server) listBooks(c *gin.Context) {
	userID, ok := auth.UserID(c)
	if !ok {
		writeError(c, http.StatusUnauthorized, "unauthorized", "missing or invalid token")
		return
	}

	books, err := s.store.ListBooksByUser(c.Request.Context(), userID)
	if err != nil {
		writeError(c, http.StatusInternalServerError, "internal", "failed to list books")
		return
	}
	out := make([]bookResponse, 0, len(books))
	for _, b := range books {
		out = append(out, publicBook(b))
	}
	c.JSON(http.StatusOK, gin.H{"books": out})
}

// getBook returns one book's metadata.
//
//	GET /api/books/:id
func (s *Server) getBook(c *gin.Context) {
	userID, ok := auth.UserID(c)
	if !ok {
		writeError(c, http.StatusUnauthorized, "unauthorized", "missing or invalid token")
		return
	}
	book, ok := s.ownedBook(c, userID)
	if !ok {
		return
	}
	c.JSON(http.StatusOK, gin.H{"book": publicBook(book)})
}

// updateBook changes a book's descriptive metadata (title/author).
//
//	PATCH /api/books/:id  {"title"?: string, "author"?: string}
func (s *Server) updateBook(c *gin.Context) {
	userID, ok := auth.UserID(c)
	if !ok {
		writeError(c, http.StatusUnauthorized, "unauthorized", "missing or invalid token")
		return
	}
	book, ok := s.ownedBook(c, userID)
	if !ok {
		return
	}

	var req struct {
		Title  *string `json:"title"`
		Author *string `json:"author"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		writeError(c, http.StatusBadRequest, "invalid_request", "body must be a JSON object with optional title/author")
		return
	}
	if req.Title == nil && req.Author == nil {
		writeError(c, http.StatusBadRequest, "invalid_request", "nothing to update: provide title or author")
		return
	}

	title, author := book.Title, book.Author
	if req.Title != nil {
		t, err := metaField(*req.Title)
		if err != nil {
			writeError(c, http.StatusBadRequest, "invalid_request", err.Error())
			return
		}
		title = t
	}
	if req.Author != nil {
		a, err := metaField(*req.Author)
		if err != nil {
			writeError(c, http.StatusBadRequest, "invalid_request", err.Error())
			return
		}
		author = a
	}

	updated, err := s.store.UpdateBookMeta(c.Request.Context(), store.UpdateBookMetaParams{
		ID:     book.ID,
		Title:  title,
		Author: author,
		UserID: userID,
	})
	if err != nil {
		writeError(c, http.StatusInternalServerError, "internal", "failed to update book")
		return
	}
	c.JSON(http.StatusOK, gin.H{"book": publicBook(updated)})
}

// deleteBook removes a book. A legacy upload deletes its S3 object and row; a
// sync-created book (client_book_id set) is soft-deleted with a tombstone so
// other devices learn of the deletion, and its asset bytes are cleaned up.
//
//	DELETE /api/books/:id
func (s *Server) deleteBook(c *gin.Context) {
	userID, ok := auth.UserID(c)
	if !ok {
		writeError(c, http.StatusUnauthorized, "unauthorized", "missing or invalid token")
		return
	}
	book, ok := s.ownedBook(c, userID)
	if !ok {
		return
	}

	// A sync-created book stores its bytes as book_assets (s3_key is empty), so
	// the legacy "delete the s3_key object" path does not apply. Tombstone it and
	// drop the assets instead; the manifest still carries the tombstone so
	// other devices remove it too.
	if book.ClientBookID != "" {
		if err := s.deleteBookAssets(c, book.ID); err != nil {
			writeError(c, http.StatusInternalServerError, "internal", "failed to remove book files")
			return
		}
		if _, err := s.store.SoftDeleteBookByClientID(c.Request.Context(), store.SoftDeleteBookByClientIDParams{
			UserID: userID, ClientBookID: book.ClientBookID,
		}); err != nil && !errors.Is(err, sql.ErrNoRows) {
			writeError(c, http.StatusInternalServerError, "internal", "failed to delete book")
			return
		}
		c.Status(http.StatusNoContent)
		return
	}

	// A legacy upload normally has no assets, but clean any it has so the hard
	// delete below never leaves orphan asset objects behind.
	if err := s.deleteBookAssets(c, book.ID); err != nil {
		writeError(c, http.StatusInternalServerError, "internal", "failed to remove book files")
		return
	}

	// Remove the bytes first so a DB row never points at a deleted object; a
	// missing object is already a no-op at the storage layer.
	if err := s.objects.Delete(c.Request.Context(), book.S3Key); err != nil {
		writeError(c, http.StatusInternalServerError, "internal", "failed to remove book file")
		return
	}
	if _, err := s.store.DeleteBook(c.Request.Context(), store.DeleteBookParams{ID: book.ID, UserID: userID}); err != nil {
		writeError(c, http.StatusInternalServerError, "internal", "failed to delete book")
		return
	}
	c.Status(http.StatusNoContent)
}

// deleteBookAssets removes a book's stored assets end to end: it drops the S3
// objects first (so no book_assets row ever points at a deleted object) and
// then deletes the book_assets rows. A missing object is an idempotent no-op
// at the storage layer; a failed object delete is logged and skipped so the
// DB hygiene below still completes and one bad blob never blocks a delete.
func (s *Server) deleteBookAssets(c *gin.Context, bookID int64) error {
	assets, err := s.store.ListBookAssets(c.Request.Context(), bookID)
	if err != nil {
		return err
	}
	for _, a := range assets {
		if a.S3Key == "" {
			continue
		}
		if err := s.objects.Delete(c.Request.Context(), a.S3Key); err != nil {
			log.Printf("deleteBookAssets: drop object %q for book %d: %v", a.S3Key, bookID, err)
		}
	}
	return s.store.DeleteBookAssets(c.Request.Context(), bookID)
}

// downloadBook streams a book's file bytes back to the client. The bytes are
// buffered to a temp file first so the response carries a correct
// Content-Length and supports Range requests (a reader seeks in a PDF), and so
// a missing object can be reported as 404 before any body is written.
//
//	GET /api/books/:id/content
func (s *Server) downloadBook(c *gin.Context) {
	userID, ok := auth.UserID(c)
	if !ok {
		writeError(c, http.StatusUnauthorized, "unauthorized", "missing or invalid token")
		return
	}
	book, ok := s.ownedBook(c, userID)
	if !ok {
		return
	}

	key, ctype := book.S3Key, book.MimeType
	if key == "" {
		// A sync-created book stores its original document as an asset rather
		// than under books.<user>. Serve the latest `original` revision so the
		// legacy content endpoint still opens cloud-synced books.
		asset, err := s.store.GetBookAssetLatest(c.Request.Context(), store.GetBookAssetLatestParams{
			BookID: book.ID, Kind: "original",
		})
		if err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				writeError(c, http.StatusNotFound, "not_found", "book content is missing")
			} else {
				writeError(c, http.StatusInternalServerError, "internal", "failed to download book")
			}
			return
		}
		key, ctype = asset.S3Key, asset.MimeType
	}

	s.serveStoredObject(c, key, ctype, book.Filename, book.UpdatedAt)
}

// serveStoredObject streams an object's bytes back with the given content type
// and filename. The bytes are buffered to a temp file first so the response
// carries a correct Content-Length and supports Range requests (a reader seeks
// in a PDF), and so a missing object reports 404 before any body is written.
func (s *Server) serveStoredObject(c *gin.Context, key, contentType, filename, updatedAt string) {
	tmp, err := os.CreateTemp("", "folio-download-*")
	if err != nil {
		writeError(c, http.StatusInternalServerError, "internal", "failed to prepare download")
		return
	}
	defer os.Remove(tmp.Name())
	defer tmp.Close()

	if err := s.objects.Get(c.Request.Context(), key, tmp); err != nil {
		if errors.Is(err, storage.ErrNotFound) {
			writeError(c, http.StatusNotFound, "not_found", "book content is missing")
		} else {
			writeError(c, http.StatusInternalServerError, "internal", "failed to download book")
		}
		return
	}
	if _, err := tmp.Seek(0, io.SeekStart); err != nil {
		writeError(c, http.StatusInternalServerError, "internal", "failed to prepare download")
		return
	}

	if contentType == "" {
		contentType = "application/octet-stream"
	}
	c.Header("Content-Type", contentType)
	c.Header("Content-Disposition", contentDisposition(filename))
	http.ServeContent(c.Writer, c.Request, filename, timeFrom(updatedAt), tmp)
}

// ownedBook resolves the :id path param and returns the book only if it
// belongs to userID. Missing, foreign, and malformed ids all read as "not
// found" so one user cannot probe another's library.
func (s *Server) ownedBook(c *gin.Context, userID int64) (store.Book, bool) {
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil || id <= 0 {
		writeError(c, http.StatusNotFound, "not_found", "book not found")
		return store.Book{}, false
	}
	book, err := s.store.GetBookByIDForUser(c.Request.Context(), store.GetBookByIDForUserParams{ID: id, UserID: userID})
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			writeError(c, http.StatusNotFound, "not_found", "book not found")
		} else {
			writeError(c, http.StatusInternalServerError, "internal", "failed to look up book")
		}
		return store.Book{}, false
	}
	return book, true
}

// metaField trims and bounds a title/author value.
func metaField(v string) (string, error) {
	v = strings.TrimSpace(v)
	if len(v) > maxBookMetaLen {
		return "", fmt.Errorf("title and author must be at most %d characters", maxBookMetaLen)
	}
	return v, nil
}

// sniffContentType peeks at the first bytes to guess the file type, falling
// back to the client-declared type when the bytes are not recognised. The
// reader is rewound so the caller can stream it afterwards.
func sniffContentType(f multipart.File, fallback string) string {
	head := make([]byte, 512)
	n, _ := f.Read(head)
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		if fallback != "" {
			return fallback
		}
		return "application/octet-stream"
	}
	if n > 0 {
		if ct := http.DetectContentType(head[:n]); ct != "application/octet-stream" {
			return ct
		}
	}
	if fallback != "" {
		return fallback
	}
	return "application/octet-stream"
}

// contentDisposition builds a safe attachment header for the original name.
func contentDisposition(filename string) string {
	if filename == "" {
		filename = "book"
	}
	// Strip header-breaking characters; the name is cosmetic only.
	filename = strings.NewReplacer("\r", "", "\n", "", "\"", "", "\\", "").Replace(filename)
	return fmt.Sprintf(`attachment; filename="%s"`, filename)
}

// timeFrom parses an RFC3339 timestamp for Last-Modified, yielding the zero
// time (which omits the header) when the value is absent or unparsable.
func timeFrom(s string) time.Time {
	t, err := time.Parse(time.RFC3339, s)
	if err != nil {
		return time.Time{}
	}
	return t
}
