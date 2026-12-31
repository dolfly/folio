// Command server runs the folio backend: a gin HTTP API over SQLite, plus
// (optionally) the built SPA's static files for the single-container deploy.
package main

import (
	"flag"
	"fmt"
	"log"

	"github.com/dolfly/folio/server/internal/api"
	"github.com/dolfly/folio/server/internal/auth"
	"github.com/dolfly/folio/server/internal/config"
	"github.com/dolfly/folio/server/internal/database"
	"github.com/dolfly/folio/server/internal/storage"
	"github.com/dolfly/folio/server/internal/store"
	"github.com/dolfly/folio/server/internal/tts"
)

// version is stamped at build time with
//
//	go build -ldflags "-X main.version=0.1.0"
//
// The default "dev" marks a local, unstamped build (DO-798).
var version = "dev"

func main() {
	showVersion := flag.Bool("version", false, "print the version and exit")
	flag.Parse()
	if *showVersion {
		fmt.Println(version)
		return
	}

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

	objects := storage.NewRC(cfg.RCBin, cfg.S3Alias, cfg.S3Bucket)
	// Migrate any legacy book object keys (`books/<uid>/<rand>`) to the sha256
	// scheme. Best-effort and idempotent: a failure is logged, never fatal, and
	// a book is never deleted unless its object is safely copied first.
	if err := database.RekeyBooks(db, objects); err != nil {
		log.Printf("warning: book key migration: %v", err)
	}

	server := api.NewServer(
		store.New(db),
		auth.NewTokenManager(cfg.JWTSecret, cfg.TokenTTL),
		objects,
	).WithStaticDir(cfg.StaticDir).
		WithTTS(tts.NewChain(
			tts.NewVoxCPM(cfg.VoxCPMURL, cfg.VoxCPMModel, cfg.VoxCPMVoice),
			tts.NewEdgeTTS(cfg.EdgeTTSBin, cfg.EdgeTTSVoice),
		))
	log.Printf("folio server %s listening on %s", version, cfg.Addr)
	if err := server.Router().Run(cfg.Addr); err != nil {
		log.Fatalf("serve: %v", err)
	}
}
