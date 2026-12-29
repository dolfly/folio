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
SELECT * FROM books WHERE user_id = ?1 ORDER BY id DESC;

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
