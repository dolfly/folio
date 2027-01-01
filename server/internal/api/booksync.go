package api

import (
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"os"
	"strconv"
	"strings"

	"github.com/gin-gonic/gin"

	"github.com/dolfly/folio/server/internal/auth"
	"github.com/dolfly/folio/server/internal/bookkey"
	"github.com/dolfly/folio/server/internal/store"
)

// Book cloud sync (DO-888): the domain model and API that let a signed-in
// device push/pull book manifests, per-book state, and asset revisions. See
// docs/cloud-sync.md for the full contract.

const (
	// maxClientBookID bounds the stable client-side book identity.
	maxClientBookID = 200
	// maxFingerprint bounds the content fingerprint ("sha256:size").
	maxFingerprint = 200
	// maxSourceKind bounds the source tag ("pdf", "epub", "txt", …).
	maxSourceKind = 64
	// maxMimeTypeLen bounds a client-declared MIME type.
	maxMimeTypeLen = 255
	// maxManifestBatch caps one PUT /sync/manifest request.
	maxManifestBatch = 500
	// maxAssetBytes caps an asset upload (250 MB).
	maxAssetBytes = 250 << 20
	// maxStateDocBytes caps each per-book state JSON document.
	maxStateDocBytes = 2 << 20
)

// assetKinds are the only asset kinds the server accepts. The server mints the
// s3_key and revision for each; clients never choose paths.
var assetKinds = map[string]bool{
	"original":      true,
	"converted_pdf": true,
	"source":        true,
	"typeset_map":   true,
	"cover":         true,
	"own_cover":     true,
	"full_text":     true,
}

// manifestInput is one entry of PUT /api/books/sync/manifest. deleted=true
// writes a soft-delete tombstone instead of upserting metadata.
type manifestInput struct {
	ClientBookID string `json:"clientBookId"`
	Fingerprint  string `json:"fingerprint"`
	Title        string `json:"title"`
	Author       string `json:"author"`
	Filename     string `json:"filename"`
	MimeType     string `json:"mimeType"`
	SizeBytes    int64  `json:"sizeBytes"`
	Source       string `json:"source"`
	Deleted      bool   `json:"deleted"`
}

// manifestResponse is the sync-facing book shape. It omits user_id and s3_key
// (server internals) but includes the sync identity and tombstone so a device
// can reconcile.
type manifestResponse struct {
	ID           int64   `json:"id"`
	ClientBookID string  `json:"clientBookId"`
	Fingerprint  string  `json:"fingerprint"`
	Title        string  `json:"title"`
	Author       string  `json:"author"`
	Filename     string  `json:"filename"`
	MimeType     string  `json:"mimeType"`
	SizeBytes    int64   `json:"sizeBytes"`
	Source       string  `json:"source"`
	SyncState    string  `json:"syncState"`
	DeletedAt    *string `json:"deletedAt,omitempty"`
	CreatedAt    string  `json:"createdAt"`
	UpdatedAt    string  `json:"updatedAt"`
}

func publicManifest(b store.Book) manifestResponse {
	var deletedAt *string
	if b.DeletedAt.Valid {
		deletedAt = &b.DeletedAt.String
	}
	return manifestResponse{
		ID:           b.ID,
		ClientBookID: b.ClientBookID,
		Fingerprint:  b.Fingerprint,
		Title:        b.Title,
		Author:       b.Author,
		Filename:     b.Filename,
		MimeType:     b.MimeType,
		SizeBytes:    b.SizeBytes,
		Source:       b.Source,
		SyncState:    b.SyncState,
		DeletedAt:    deletedAt,
		CreatedAt:    b.CreatedAt,
		UpdatedAt:    b.UpdatedAt,
	}
}

// listBookManifest returns the caller's books as sync manifests, including
// soft-deleted tombstones so a fresh device can see deletions.
//
//	GET /api/books/sync/manifest
func (s *Server) listBookManifest(c *gin.Context) {
	userID, ok := auth.UserID(c)
	if !ok {
		writeError(c, http.StatusUnauthorized, "unauthorized", "missing or invalid token")
		return
	}
	books, err := s.store.ListBookManifestsByUser(c.Request.Context(), userID)
	if err != nil {
		writeError(c, http.StatusInternalServerError, "internal", "failed to list books")
		return
	}
	out := make([]manifestResponse, 0, len(books))
	for _, b := range books {
		out = append(out, publicManifest(b))
	}
	c.JSON(http.StatusOK, gin.H{"books": out})
}

// putBookManifest upserts (or soft-deletes) a batch of book manifests,
// idempotently keyed by clientBookId.
//
//	PUT /api/books/sync/manifest  {"books": [{...}]}
func (s *Server) putBookManifest(c *gin.Context) {
	userID, ok := auth.UserID(c)
	if !ok {
		writeError(c, http.StatusUnauthorized, "unauthorized", "missing or invalid token")
		return
	}

	var body struct {
		Books []manifestInput `json:"books"`
	}
	if err := c.ShouldBindJSON(&body); err != nil || body.Books == nil {
		writeError(c, http.StatusBadRequest, "invalid_request", "books must be a JSON array of manifests")
		return
	}
	if len(body.Books) > maxManifestBatch {
		writeError(c, http.StatusBadRequest, "invalid_request", "too many books in one request")
		return
	}

	out := make([]manifestResponse, 0, len(body.Books))
	for _, in := range body.Books {
		clientBookID, err := bound(in.ClientBookID, maxClientBookID)
		if err != nil {
			writeError(c, http.StatusBadRequest, "invalid_request", err.Error())
			return
		}
		if clientBookID == "" {
			writeError(c, http.StatusBadRequest, "invalid_request", "clientBookId is required")
			return
		}
		if in.SizeBytes < 0 {
			writeError(c, http.StatusBadRequest, "invalid_request", "sizeBytes must not be negative")
			return
		}

		if in.Deleted {
			row, err := s.store.SoftDeleteBookByClientID(c.Request.Context(), store.SoftDeleteBookByClientIDParams{
				UserID: userID, ClientBookID: clientBookID,
			})
			if err != nil && !errors.Is(err, sql.ErrNoRows) {
				writeError(c, http.StatusInternalServerError, "internal", "failed to delete book")
				return
			}
			if err == nil {
				// The tombstone landed: drop the book's assets (S3 objects then
				// metadata rows) best-effort. Object-delete failures are already
				// logged and skipped inside deleteBookAssets, and a DB hiccup here
				// must not turn a successful soft delete into a 500.
				if aerr := s.deleteBookAssets(c, row.ID); aerr != nil {
					log.Printf("putBookManifest: cleanup assets for book %d: %v", row.ID, aerr)
				}
				out = append(out, publicManifest(row))
			}
			continue
		}

		fingerprint, err := bound(in.Fingerprint, maxFingerprint)
		if err != nil {
			writeError(c, http.StatusBadRequest, "invalid_request", err.Error())
			return
		}
		source, err := bound(in.Source, maxSourceKind)
		if err != nil {
			writeError(c, http.StatusBadRequest, "invalid_request", err.Error())
			return
		}
		mimeType, err := bound(in.MimeType, maxMimeTypeLen)
		if err != nil {
			writeError(c, http.StatusBadRequest, "invalid_request", err.Error())
			return
		}
		title, err := metaField(in.Title)
		if err != nil {
			writeError(c, http.StatusBadRequest, "invalid_request", err.Error())
			return
		}
		author, err := metaField(in.Author)
		if err != nil {
			writeError(c, http.StatusBadRequest, "invalid_request", err.Error())
			return
		}
		filename, err := bound(in.Filename, maxBookMetaLen)
		if err != nil {
			writeError(c, http.StatusBadRequest, "invalid_request", err.Error())
			return
		}

		row, err := s.store.UpsertBookManifest(c.Request.Context(), store.UpsertBookManifestParams{
			UserID:       userID,
			ClientBookID: clientBookID,
			Fingerprint:  fingerprint,
			Title:        title,
			Author:       author,
			Filename:     filename,
			MimeType:     mimeType,
			SizeBytes:    in.SizeBytes,
			S3Key:        "",
			Source:       source,
		})
		if err != nil {
			writeError(c, http.StatusInternalServerError, "internal", "failed to save book manifest")
			return
		}
		out = append(out, publicManifest(row))
	}

	c.JSON(http.StatusOK, gin.H{"books": out})
}

// bookStateResponse is the per-book structured state, returned and accepted as
// three JSON documents. RawMessage lets the stored JSON round-trip verbatim.
type bookStateResponse struct {
	Settings     json.RawMessage `json:"settings"`
	ReadingState json.RawMessage `json:"readingState"`
	Annotations  json.RawMessage `json:"annotations"`
	UpdatedAt    string          `json:"updatedAt"`
}

// stateBody is the request shape for PUT/PATCH /api/books/:id/state. Pointer
// fields distinguish "absent" from "null".
type stateBody struct {
	Settings     *json.RawMessage `json:"settings"`
	ReadingState *json.RawMessage `json:"readingState"`
	Annotations  *json.RawMessage `json:"annotations"`
}

// normalizeObject validates that a state document is a JSON object and returns
// its compact form for storage.
func normalizeObject(raw *json.RawMessage) (string, error) {
	if raw == nil {
		return "", errStateMissing
	}
	var v any
	if err := json.Unmarshal(*raw, &v); err != nil {
		return "", errStateNotObject
	}
	m, ok := v.(map[string]any)
	if !ok {
		return "", errStateNotObject
	}
	b, err := json.Marshal(m)
	if err != nil {
		return "", errStateNotObject
	}
	if len(b) > maxStateDocBytes {
		return "", errStateTooLarge
	}
	return string(b), nil
}

var (
	errStateMissing   = errors.New("state field is missing")
	errStateNotObject = errors.New("state fields must be JSON objects")
	errStateTooLarge  = errors.New("state document is too large")
)

func (s *Server) getBookState(c *gin.Context) {
	userID, ok := auth.UserID(c)
	if !ok {
		writeError(c, http.StatusUnauthorized, "unauthorized", "missing or invalid token")
		return
	}
	book, ok := s.ownedBook(c, userID)
	if !ok {
		return
	}

	row, err := s.store.GetBookState(c.Request.Context(), book.ID)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		writeError(c, http.StatusInternalServerError, "internal", "failed to read book state")
		return
	}
	empty := json.RawMessage("{}")
	if errors.Is(err, sql.ErrNoRows) {
		c.JSON(http.StatusOK, bookStateResponse{
			Settings: empty, ReadingState: empty, Annotations: empty, UpdatedAt: "",
		})
		return
	}
	c.JSON(http.StatusOK, stateFromRow(row))
}

func stateFromRow(row store.BookState) bookStateResponse {
	return bookStateResponse{
		Settings:     rawOrEmpty(row.Settings),
		ReadingState: rawOrEmpty(row.ReadingState),
		Annotations:  rawOrEmpty(row.Annotations),
		UpdatedAt:    row.UpdatedAt,
	}
}

func rawOrEmpty(s string) json.RawMessage {
	if s == "" {
		return json.RawMessage("{}")
	}
	return json.RawMessage(s)
}

// putBookState replaces all three documents (whole-document PUT). Omitted
// fields are rejected so a client cannot silently wipe state by forgetting one.
//
//	PUT /api/books/:id/state  {"settings": {...}, "readingState": {...}, "annotations": {...}}
func (s *Server) putBookState(c *gin.Context) {
	s.writeBookState(c, true)
}

// patchBookState merges at the top level: only the provided documents replace
// the stored ones; the others keep their value.
//
//	PATCH /api/books/:id/state  {"settings": {...}}  (any non-empty subset)
func (s *Server) patchBookState(c *gin.Context) {
	s.writeBookState(c, false)
}

func (s *Server) writeBookState(c *gin.Context, requireAll bool) {
	userID, ok := auth.UserID(c)
	if !ok {
		writeError(c, http.StatusUnauthorized, "unauthorized", "missing or invalid token")
		return
	}
	book, ok := s.ownedBook(c, userID)
	if !ok {
		return
	}

	var body stateBody
	if err := c.ShouldBindJSON(&body); err != nil {
		writeError(c, http.StatusBadRequest, "invalid_request", "body must be a JSON object with settings/readingState/annotations")
		return
	}
	if body.Settings == nil && body.ReadingState == nil && body.Annotations == nil {
		writeError(c, http.StatusBadRequest, "invalid_request", "nothing to update: provide settings, readingState or annotations")
		return
	}

	// Load the current state so PATCH can merge absent fields.
	current, err := s.store.GetBookState(c.Request.Context(), book.ID)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		writeError(c, http.StatusInternalServerError, "internal", "failed to read book state")
		return
	}

	settings, readingState, annotations := "{}", "{}", "{}"
	if err == nil {
		settings, readingState, annotations = current.Settings, current.ReadingState, current.Annotations
	}

	if body.Settings != nil || requireAll {
		v, err := normalizeObject(body.Settings)
		if err != nil {
			writeStateError(c, err)
			return
		}
		settings = v
	}
	if body.ReadingState != nil || requireAll {
		v, err := normalizeObject(body.ReadingState)
		if err != nil {
			writeStateError(c, err)
			return
		}
		readingState = v
	}
	if body.Annotations != nil || requireAll {
		v, err := normalizeObject(body.Annotations)
		if err != nil {
			writeStateError(c, err)
			return
		}
		annotations = v
	}

	row, err := s.store.UpsertBookState(c.Request.Context(), store.UpsertBookStateParams{
		BookID:       book.ID,
		Settings:     settings,
		ReadingState: readingState,
		Annotations:  annotations,
	})
	if err != nil {
		writeError(c, http.StatusInternalServerError, "internal", "failed to save book state")
		return
	}
	c.JSON(http.StatusOK, stateFromRow(row))
}

func writeStateError(c *gin.Context, err error) {
	switch {
	case errors.Is(err, errStateMissing):
		writeError(c, http.StatusBadRequest, "invalid_request", "settings, readingState and annotations are all required")
	case errors.Is(err, errStateNotObject):
		writeError(c, http.StatusBadRequest, "invalid_request", "settings, readingState and annotations must be JSON objects")
	case errors.Is(err, errStateTooLarge):
		writeError(c, http.StatusBadRequest, "invalid_request", "state document is too large")
	default:
		writeError(c, http.StatusBadRequest, "invalid_request", "invalid state document")
	}
}

// assetResponse is the asset shape exposed to clients; s3_key is omitted.
type assetResponse struct {
	Kind      string `json:"kind"`
	Revision  int64  `json:"revision"`
	MimeType  string `json:"mimeType"`
	SizeBytes int64  `json:"sizeBytes"`
	Sha256    string `json:"sha256"`
	UpdatedAt string `json:"updatedAt"`
}

func publicAsset(a store.BookAsset) assetResponse {
	return assetResponse{
		Kind:      a.Kind,
		Revision:  a.Revision,
		MimeType:  a.MimeType,
		SizeBytes: a.SizeBytes,
		Sha256:    a.Sha256,
		UpdatedAt: a.UpdatedAt,
	}
}

// listBookAssets returns every asset revision for a book, newest first.
//
//	GET /api/books/:id/assets
func (s *Server) listBookAssets(c *gin.Context) {
	userID, ok := auth.UserID(c)
	if !ok {
		writeError(c, http.StatusUnauthorized, "unauthorized", "missing or invalid token")
		return
	}
	book, ok := s.ownedBook(c, userID)
	if !ok {
		return
	}
	assets, err := s.store.ListBookAssets(c.Request.Context(), book.ID)
	if err != nil {
		writeError(c, http.StatusInternalServerError, "internal", "failed to list assets")
		return
	}
	out := make([]assetResponse, 0, len(assets))
	for _, a := range assets {
		out = append(out, publicAsset(a))
	}
	c.JSON(http.StatusOK, gin.H{"assets": out})
}

// uploadBookAsset stores a new asset revision. The server computes sha256 and
// size from the bytes and mints the next revision and s3_key.
//
//	PUT /api/books/:id/assets/:kind  (multipart/form-data: file)
func (s *Server) uploadBookAsset(c *gin.Context) {
	userID, ok := auth.UserID(c)
	if !ok {
		writeError(c, http.StatusUnauthorized, "unauthorized", "missing or invalid token")
		return
	}
	book, ok := s.ownedBook(c, userID)
	if !ok {
		return
	}
	kind := c.Param("kind")
	if !assetKinds[kind] {
		writeError(c, http.StatusBadRequest, "invalid_request", "unknown asset kind")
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

	tmp, err := os.CreateTemp("", "folio-asset-*")
	if err != nil {
		writeError(c, http.StatusInternalServerError, "internal", "failed to prepare upload")
		return
	}
	defer os.Remove(tmp.Name())
	defer tmp.Close()

	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(tmp, h), file)
	if err != nil {
		writeError(c, http.StatusInternalServerError, "internal", "failed to read upload")
		return
	}
	if n > maxAssetBytes {
		writeError(c, http.StatusRequestEntityTooLarge, "too_large", "asset is too large")
		return
	}
	if _, err := tmp.Seek(0, io.SeekStart); err != nil {
		writeError(c, http.StatusInternalServerError, "internal", "failed to prepare upload")
		return
	}
	sum := hex.EncodeToString(h.Sum(nil))

	revision, err := s.nextAssetRevision(c, book.ID, kind)
	if err != nil {
		writeError(c, http.StatusInternalServerError, "internal", "failed to allocate asset revision")
		return
	}
	key := bookkey.AssetKey(userID, book.ID, kind, revision)

	if err := s.objects.Put(c.Request.Context(), key, contentType, tmp); err != nil {
		writeError(c, http.StatusInternalServerError, "internal", "failed to store asset")
		return
	}

	asset, err := s.store.CreateBookAsset(c.Request.Context(), store.CreateBookAssetParams{
		BookID:    book.ID,
		Kind:      kind,
		Revision:  revision,
		MimeType:  contentType,
		SizeBytes: n,
		Sha256:    sum,
		S3Key:     key,
	})
	if err != nil {
		_ = s.objects.Delete(c.Request.Context(), key)
		writeError(c, http.StatusInternalServerError, "internal", "failed to save asset metadata")
		return
	}
	c.JSON(http.StatusCreated, gin.H{"asset": publicAsset(asset)})
}

func (s *Server) nextAssetRevision(c *gin.Context, bookID int64, kind string) (int64, error) {
	latest, err := s.store.GetBookAssetLatest(c.Request.Context(), store.GetBookAssetLatestParams{
		BookID: bookID, Kind: kind,
	})
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return 1, nil
		}
		return 0, err
	}
	return latest.Revision + 1, nil
}

// downloadBookAsset streams an asset revision's bytes. Without ?revision=N it
// serves the latest; the sha256 in the list response lets a client verify the
// bytes after download.
//
//	GET /api/books/:id/assets/:kind[?revision=N]
func (s *Server) downloadBookAsset(c *gin.Context) {
	userID, ok := auth.UserID(c)
	if !ok {
		writeError(c, http.StatusUnauthorized, "unauthorized", "missing or invalid token")
		return
	}
	book, ok := s.ownedBook(c, userID)
	if !ok {
		return
	}
	kind := c.Param("kind")
	if !assetKinds[kind] {
		writeError(c, http.StatusBadRequest, "invalid_request", "unknown asset kind")
		return
	}

	var asset store.BookAsset
	var err error
	if revStr := c.Query("revision"); revStr != "" {
		rev, perr := strconv.ParseInt(revStr, 10, 64)
		if perr != nil || rev <= 0 {
			writeError(c, http.StatusBadRequest, "invalid_request", "revision must be a positive integer")
			return
		}
		asset, err = s.store.GetBookAsset(c.Request.Context(), store.GetBookAssetParams{BookID: book.ID, Kind: kind, Revision: rev})
	} else {
		asset, err = s.store.GetBookAssetLatest(c.Request.Context(), store.GetBookAssetLatestParams{BookID: book.ID, Kind: kind})
	}
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			writeError(c, http.StatusNotFound, "not_found", "asset not found")
		} else {
			writeError(c, http.StatusInternalServerError, "internal", "failed to read asset")
		}
		return
	}
	s.serveStoredObject(c, asset.S3Key, asset.MimeType, assetFilename(book, kind), asset.UpdatedAt)
}

func assetFilename(book store.Book, kind string) string {
	name := strings.TrimSpace(book.Filename)
	if name == "" {
		return "asset"
	}
	return name + "." + kind
}

// bound trims and bounds a free-text sync field.
func bound(v string, max int) (string, error) {
	v = strings.TrimSpace(v)
	if len(v) > max {
		return "", errors.New("field too long")
	}
	return v, nil
}
