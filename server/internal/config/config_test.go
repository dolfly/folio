package config

import (
	"testing"
	"time"
)

func TestLoadDefaults(t *testing.T) {
	t.Setenv("FOLIO_ADDR", "")
	t.Setenv("FOLIO_DB_PATH", "")
	t.Setenv("FOLIO_JWT_SECRET", "")
	t.Setenv("FOLIO_TOKEN_TTL", "")
	t.Setenv("FOLIO_RC_BIN", "")
	t.Setenv("FOLIO_S3_ALIAS", "")
	t.Setenv("FOLIO_S3_BUCKET", "")

	cfg := Load()
	if cfg.Addr != ":8080" {
		t.Errorf("Addr = %q, want :8080", cfg.Addr)
	}
	if cfg.DBPath != "data/folio.db" {
		t.Errorf("DBPath = %q, want data/folio.db", cfg.DBPath)
	}
	if cfg.JWTSecret != "" {
		t.Errorf("JWTSecret = %q, want empty", cfg.JWTSecret)
	}
	if cfg.TokenTTL != 720*time.Hour {
		t.Errorf("TokenTTL = %v, want 720h", cfg.TokenTTL)
	}
	if cfg.RCBin != "rc" {
		t.Errorf("RCBin = %q, want rc", cfg.RCBin)
	}
	if cfg.S3Alias != "fnnas" {
		t.Errorf("S3Alias = %q, want fnnas", cfg.S3Alias)
	}
	if cfg.S3Bucket != "folio" {
		t.Errorf("S3Bucket = %q, want folio", cfg.S3Bucket)
	}
}

func TestLoadOverrides(t *testing.T) {
	t.Setenv("FOLIO_ADDR", "127.0.0.1:9090")
	t.Setenv("FOLIO_DB_PATH", "/tmp/x.db")
	t.Setenv("FOLIO_JWT_SECRET", "secret")
	t.Setenv("FOLIO_TOKEN_TTL", "24h")
	t.Setenv("FOLIO_RC_BIN", "/usr/local/bin/rc")
	t.Setenv("FOLIO_S3_ALIAS", "other")
	t.Setenv("FOLIO_S3_BUCKET", "other-bucket")

	cfg := Load()
	if cfg.Addr != "127.0.0.1:9090" {
		t.Errorf("Addr = %q", cfg.Addr)
	}
	if cfg.DBPath != "/tmp/x.db" {
		t.Errorf("DBPath = %q", cfg.DBPath)
	}
	if cfg.JWTSecret != "secret" {
		t.Errorf("JWTSecret = %q", cfg.JWTSecret)
	}
	if cfg.TokenTTL != 24*time.Hour {
		t.Errorf("TokenTTL = %v", cfg.TokenTTL)
	}
	if cfg.RCBin != "/usr/local/bin/rc" {
		t.Errorf("RCBin = %q", cfg.RCBin)
	}
	if cfg.S3Alias != "other" {
		t.Errorf("S3Alias = %q", cfg.S3Alias)
	}
	if cfg.S3Bucket != "other-bucket" {
		t.Errorf("S3Bucket = %q", cfg.S3Bucket)
	}
}

func TestLoadInvalidTTLKeepsDefault(t *testing.T) {
	t.Setenv("FOLIO_TOKEN_TTL", "not-a-duration")
	if got := Load().TokenTTL; got != 720*time.Hour {
		t.Errorf("TokenTTL = %v, want default 720h", got)
	}
}
