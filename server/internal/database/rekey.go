package database

import (
	"context"
	"database/sql"
	"fmt"
	"io"
	"log"
	"os"

	"github.com/dolfly/folio/server/internal/bookkey"
	"github.com/dolfly/folio/server/internal/storage"
)

// bookRow is the subset of a books row the key migration needs.
type bookRow struct {
	id       int64
	userID   int64
	s3Key    string
	mimeType string
}

// RekeyBooks migrates legacy book object keys (`books/<user_id>/<object_id>`)
// to the sha256 scheme (`books/<sha256(userID:objectID)>`). For each legacy
// book it copies the object to the new key, rewrites the row, then removes the
// old object.
//
// It is idempotent — only legacy-shaped keys are touched, so a row already on
// the sha256 scheme is skipped — and best-effort: a book whose object is
// missing or whose copy fails is left untouched on its legacy key (never
// deleted), so a migration can never lose a book. Per-book failures are logged
// and do not abort the rest. Only failures that prevent reading or updating the
// books table are returned as an error.
func RekeyBooks(db *sql.DB, objects storage.ObjectStore) error {
	if objects == nil {
		return fmt.Errorf("rekey: nil object store")
	}

	rows, err := db.Query(`SELECT id, user_id, s3_key, mime_type FROM books`)
	if err != nil {
		return fmt.Errorf("rekey: list books: %w", err)
	}

	var legacy []bookRow
	for rows.Next() {
		var b bookRow
		if err := rows.Scan(&b.id, &b.userID, &b.s3Key, &b.mimeType); err != nil {
			rows.Close()
			return fmt.Errorf("rekey: scan book: %w", err)
		}
		if _, ok := bookkey.LegacyObjectID(b.s3Key); ok {
			legacy = append(legacy, b)
		}
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return fmt.Errorf("rekey: iterate books: %w", err)
	}
	// Close before the writes below: a pooled (or single-conn) database must
	// release the read transaction/cursor before Exec/Query run again.
	if err := rows.Close(); err != nil {
		return fmt.Errorf("rekey: close rows: %w", err)
	}

	ctx := context.Background()
	for _, b := range legacy {
		if err := rekeyOne(ctx, db, objects, b); err != nil {
			// Best-effort: one bad object must not block the rest or the boot.
			log.Printf("rekey: skip book %d (%s): %v", b.id, b.s3Key, err)
		}
	}
	return nil
}

func rekeyOne(ctx context.Context, db *sql.DB, objects storage.ObjectStore, b bookRow) error {
	objectID, _ := bookkey.LegacyObjectID(b.s3Key)
	newKey := bookkey.ObjectKey(b.userID, objectID)

	tmp, err := os.CreateTemp("", "folio-rekey-*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	defer tmp.Close()

	// Copy before touching the row, so the legacy object always remains until
	// the new key is durable and the row points at it.
	if err := objects.Get(ctx, b.s3Key, tmp); err != nil {
		return fmt.Errorf("read legacy object: %w", err)
	}
	if _, err := tmp.Seek(0, io.SeekStart); err != nil {
		return err
	}
	if err := objects.Put(ctx, newKey, b.mimeType, tmp); err != nil {
		return fmt.Errorf("write re-keyed object: %w", err)
	}
	if _, err := db.Exec(`UPDATE books SET s3_key = ? WHERE id = ?`, newKey, b.id); err != nil {
		// Both objects now exist but the row still points at the legacy key:
		// safe, a retry copies again.
		return fmt.Errorf("update row: %w", err)
	}
	if err := objects.Delete(ctx, b.s3Key); err != nil {
		// The old object lingers but is never read again; harmless.
		log.Printf("rekey: book %d: failed to remove legacy object %s: %v", b.id, b.s3Key, err)
	}
	return nil
}
