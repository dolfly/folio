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
