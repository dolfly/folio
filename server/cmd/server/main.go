// Command server runs the folio backend: a gin HTTP API over SQLite.
package main

import (
	"log"

	"github.com/dolfly/folio/server/internal/api"
	"github.com/dolfly/folio/server/internal/auth"
	"github.com/dolfly/folio/server/internal/config"
	"github.com/dolfly/folio/server/internal/database"
	"github.com/dolfly/folio/server/internal/storage"
	"github.com/dolfly/folio/server/internal/store"
)

func main() {
	cfg := config.Load()

	if cfg.JWTSecret == "" {
		log.Fatal("FOLIO_JWT_SECRET is required; set it to a long random value (e.g. `openssl rand -hex 32`)")
	}
	if len(cfg.JWTSecret) < 32 {
		log.Println("warning: FOLIO_JWT_SECRET is shorter than 32 bytes; use a stronger secret in production")
	}

	db, err := database.Open(cfg.DBPath)
	if err != nil {
		log.Fatalf("open database: %v", err)
	}
	defer db.Close()

	if err := database.Migrate(db); err != nil {
		log.Fatalf("migrate database: %v", err)
	}

	server := api.NewServer(
		store.New(db),
		auth.NewTokenManager(cfg.JWTSecret, cfg.TokenTTL),
		storage.NewRC(cfg.RCBin, cfg.S3Alias, cfg.S3Bucket),
	)
	log.Printf("folio server listening on %s", cfg.Addr)
	if err := server.Router().Run(cfg.Addr); err != nil {
		log.Fatalf("serve: %v", err)
	}
}
