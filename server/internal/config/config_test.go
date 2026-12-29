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
}

func TestLoadOverrides(t *testing.T) {
	t.Setenv("FOLIO_ADDR", "127.0.0.1:9090")
	t.Setenv("FOLIO_DB_PATH", "/tmp/x.db")
	t.Setenv("FOLIO_JWT_SECRET", "secret")
	t.Setenv("FOLIO_TOKEN_TTL", "24h")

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
}

func TestLoadInvalidTTLKeepsDefault(t *testing.T) {
	t.Setenv("FOLIO_TOKEN_TTL", "not-a-duration")
	if got := Load().TokenTTL; got != 720*time.Hour {
		t.Errorf("TokenTTL = %v, want default 720h", got)
	}
}
