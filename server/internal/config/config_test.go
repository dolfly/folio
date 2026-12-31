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
	t.Setenv("FOLIO_STATIC_DIR", "")
	t.Setenv("FOLIO_VOXCPM_URL", "")
	t.Setenv("FOLIO_VOXCPM_MODEL", "")
	t.Setenv("FOLIO_VOXCPM_VOICE", "")
	t.Setenv("FOLIO_EDGE_TTS_BIN", "")
	t.Setenv("FOLIO_EDGE_TTS_VOICE", "")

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
	if cfg.StaticDir != "" {
		t.Errorf("StaticDir = %q, want empty", cfg.StaticDir)
	}
	if cfg.VoxCPMURL != "" {
		t.Errorf("VoxCPMURL = %q, want empty", cfg.VoxCPMURL)
	}
	if cfg.VoxCPMModel != "voxcpm" {
		t.Errorf("VoxCPMModel = %q, want voxcpm", cfg.VoxCPMModel)
	}
	if cfg.VoxCPMVoice != "default" {
		t.Errorf("VoxCPMVoice = %q, want default", cfg.VoxCPMVoice)
	}
	if cfg.EdgeTTSBin != "edge-tts" {
		t.Errorf("EdgeTTSBin = %q, want edge-tts", cfg.EdgeTTSBin)
	}
	if cfg.EdgeTTSVoice != "zh-CN-XiaoxiaoNeural" {
		t.Errorf("EdgeTTSVoice = %q, want zh-CN-XiaoxiaoNeural", cfg.EdgeTTSVoice)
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
	t.Setenv("FOLIO_STATIC_DIR", "/srv/static")
	t.Setenv("FOLIO_VOXCPM_URL", "http://vox:8000")
	t.Setenv("FOLIO_VOXCPM_MODEL", "voxcpm2")
	t.Setenv("FOLIO_VOXCPM_VOICE", "design_f")
	t.Setenv("FOLIO_EDGE_TTS_BIN", "/usr/local/bin/edge-tts")
	t.Setenv("FOLIO_EDGE_TTS_VOICE", "zh-CN-YunxiNeural")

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
	if cfg.StaticDir != "/srv/static" {
		t.Errorf("StaticDir = %q", cfg.StaticDir)
	}
	if cfg.VoxCPMURL != "http://vox:8000" {
		t.Errorf("VoxCPMURL = %q", cfg.VoxCPMURL)
	}
	if cfg.VoxCPMModel != "voxcpm2" {
		t.Errorf("VoxCPMModel = %q", cfg.VoxCPMModel)
	}
	if cfg.VoxCPMVoice != "design_f" {
		t.Errorf("VoxCPMVoice = %q", cfg.VoxCPMVoice)
	}
	if cfg.EdgeTTSBin != "/usr/local/bin/edge-tts" {
		t.Errorf("EdgeTTSBin = %q", cfg.EdgeTTSBin)
	}
	if cfg.EdgeTTSVoice != "zh-CN-YunxiNeural" {
		t.Errorf("EdgeTTSVoice = %q", cfg.EdgeTTSVoice)
	}
}

func TestLoadInvalidTTLKeepsDefault(t *testing.T) {
	t.Setenv("FOLIO_TOKEN_TTL", "not-a-duration")
	if got := Load().TokenTTL; got != 720*time.Hour {
		t.Errorf("TokenTTL = %v, want default 720h", got)
	}
}
