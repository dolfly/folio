-- Book cloud sync (DO-888): stable client identity, soft-delete tombstones,
-- per-book structured state, and asset revisions. See docs/cloud-sync.md for
-- the full model and API contract.

-- books gains the sync identity columns. Rows created before this migration
-- (the manual POST /api/books upload path) keep an empty client_book_id: they
-- are not auto-linked to a device. The empty id is deliberately allowed so
-- legacy rows can coexist without a synthetic identity.
ALTER TABLE books ADD COLUMN client_book_id TEXT NOT NULL DEFAULT '';
ALTER TABLE books ADD COLUMN fingerprint     TEXT NOT NULL DEFAULT '';
ALTER TABLE books ADD COLUMN source          TEXT NOT NULL DEFAULT '';
ALTER TABLE books ADD COLUMN sync_state      TEXT NOT NULL DEFAULT 'synced';
ALTER TABLE books ADD COLUMN deleted_at      TEXT;

-- Only books with a real client id must be unique per user. The partial index
-- is also the lookup path the manifest upsert conflicts against.
CREATE UNIQUE INDEX IF NOT EXISTS idx_books_user_client ON books(user_id, client_book_id) WHERE client_book_id != '';
CREATE INDEX IF NOT EXISTS idx_books_user_fingerprint ON books(user_id, fingerprint);

-- Per-book structured state (settings / reading state / annotations), one row
-- per book. Each field is a JSON document so a device can merge field-wise
-- instead of overwriting the whole book; the merge itself is client-side.
CREATE TABLE IF NOT EXISTS book_state (
    book_id       INTEGER PRIMARY KEY REFERENCES books(id) ON DELETE CASCADE,
    settings      TEXT NOT NULL DEFAULT '{}',
    reading_state TEXT NOT NULL DEFAULT '{}',
    annotations   TEXT NOT NULL DEFAULT '{}',
    updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Asset revisions. The server mints the s3_key and the revision; clients never
-- choose storage paths. Re-uploading the same kind appends a new revision, so
-- a device can verify sha256 before replacing a local copy.
CREATE TABLE IF NOT EXISTS book_assets (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    book_id    INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    kind       TEXT NOT NULL,
    revision   INTEGER NOT NULL DEFAULT 1,
    mime_type  TEXT NOT NULL DEFAULT '',
    size_bytes INTEGER NOT NULL DEFAULT 0,
    sha256     TEXT NOT NULL DEFAULT '',
    s3_key     TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_book_assets_book_id ON book_assets(book_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_book_assets_kind_rev ON book_assets(book_id, kind, revision);
