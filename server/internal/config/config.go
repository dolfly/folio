// Package config loads server configuration from environment variables with
// sane development defaults. Everything the server needs at boot is here so
// tests and the binary share one source of truth.
package config

import (
	"os"
	"time"
)

// Config holds the runtime configuration for the folio server.
type Config struct {
	// Addr is the listen address, e.g. ":8080".
	Addr string
	// DBPath is the SQLite file path, or ":memory:" for an in-memory database.
	DBPath string
	// JWTSecret signs session tokens. Required in production.
	JWTSecret string
	// TokenTTL is how long an issued session token stays valid.
	TokenTTL time.Duration
	// RCBin is the path (or bare name) of the `rc` object-storage CLI that
	// carries the S3 credentials in its own alias config.
	RCBin string
	// S3Alias is the `rc` alias name for the book bucket, e.g. "fnnas".
	S3Alias string
	// S3Bucket is the bucket books are stored in, e.g. "folio".
	S3Bucket string
	// StaticDir, when non-empty, points at the built SPA's dist/ directory
	// that the server serves at "/" with an SPA fallback (history-mode deep
	// links). Empty (the default) keeps the API-only behaviour used by the
	// desktop shell, which embeds the SPA itself.
	StaticDir string
}

// Load reads configuration from the environment, falling back to defaults.
func Load() Config {
	return Config{
		Addr:      getenv("FOLIO_ADDR", ":8080"),
		DBPath:    getenv("FOLIO_DB_PATH", "data/folio.db"),
		JWTSecret: os.Getenv("FOLIO_JWT_SECRET"),
		TokenTTL:  getenvDuration("FOLIO_TOKEN_TTL", 720*time.Hour),
		RCBin:     getenv("FOLIO_RC_BIN", "rc"),
		S3Alias:   getenv("FOLIO_S3_ALIAS", "fnnas"),
		S3Bucket:  getenv("FOLIO_S3_BUCKET", "folio"),
		StaticDir: os.Getenv("FOLIO_STATIC_DIR"),
	}
}

func getenv(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

func getenvDuration(key string, fallback time.Duration) time.Duration {
	v := os.Getenv(key)
	if v == "" {
		return fallback
	}
	d, err := time.ParseDuration(v)
	if err != nil {
		return fallback
	}
	return d
}
