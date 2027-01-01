-- name: CreateUser :one
INSERT INTO users (username, password_hash)
VALUES (?1, ?2)
RETURNING *;

-- name: GetUserByUsername :one
SELECT * FROM users WHERE username = ?1;

-- name: GetUserByID :one
SELECT * FROM users WHERE id = ?1;

-- name: GetUserSettings :one
SELECT * FROM user_settings WHERE user_id = ?1;

-- name: UpsertUserSettings :one
INSERT INTO user_settings (user_id, settings)
VALUES (?1, ?2)
ON CONFLICT (user_id) DO UPDATE SET
    settings   = excluded.settings,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
RETURNING *;

-- name: CreateBook :one
INSERT INTO books (user_id, title, author, filename, mime_type, size_bytes, s3_key)
VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
RETURNING *;

-- name: GetBookByIDForUser :one
SELECT * FROM books WHERE id = ?1 AND user_id = ?2;

-- name: ListBooksByUser :many
SELECT * FROM books WHERE user_id = ?1 AND deleted_at IS NULL ORDER BY id DESC;

-- name: UpdateBookMeta :one
UPDATE books
SET title      = ?2,
    author     = ?3,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE id = ?1 AND user_id = ?4
RETURNING *;

-- name: DeleteBook :one
DELETE FROM books WHERE id = ?1 AND user_id = ?2
RETURNING *;

-- name: UpsertBookManifest :one
INSERT INTO books (user_id, client_book_id, fingerprint, title, author, filename, mime_type, size_bytes, s3_key, source)
VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
ON CONFLICT (user_id, client_book_id) WHERE client_book_id != '' DO UPDATE SET
    fingerprint = excluded.fingerprint,
    title       = excluded.title,
    author      = excluded.author,
    filename    = excluded.filename,
    mime_type   = excluded.mime_type,
    size_bytes  = excluded.size_bytes,
    source      = excluded.source,
    sync_state  = 'synced',
    updated_at  = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
RETURNING *;

-- name: SoftDeleteBookByClientID :one
UPDATE books
SET deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    sync_state = 'deleted',
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE user_id = ?1 AND client_book_id = ?2 AND deleted_at IS NULL
RETURNING *;

-- name: ListBookManifestsByUser :many
SELECT * FROM books WHERE user_id = ?1 ORDER BY updated_at DESC;

-- name: GetBookState :one
SELECT * FROM book_state WHERE book_id = ?1;

-- name: UpsertBookState :one
INSERT INTO book_state (book_id, settings, reading_state, annotations)
VALUES (?1, ?2, ?3, ?4)
ON CONFLICT (book_id) DO UPDATE SET
    settings      = excluded.settings,
    reading_state = excluded.reading_state,
    annotations   = excluded.annotations,
    updated_at    = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
RETURNING *;

-- name: ListBookAssets :many
SELECT * FROM book_assets WHERE book_id = ?1 ORDER BY revision DESC;

-- name: DeleteBookAssets :exec
DELETE FROM book_assets WHERE book_id = ?1;

-- name: GetBookAssetLatest :one
SELECT * FROM book_assets WHERE book_id = ?1 AND kind = ?2 ORDER BY revision DESC LIMIT 1;

-- name: GetBookAsset :one
SELECT * FROM book_assets WHERE book_id = ?1 AND kind = ?2 AND revision = ?3;

-- name: CreateBookAsset :one
INSERT INTO book_assets (book_id, kind, revision, mime_type, size_bytes, sha256, s3_key)
VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
RETURNING *;
