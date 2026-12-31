package api

import (
	"context"
	"encoding/base64"
	"errors"
	"net/http"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/dolfly/folio/server/internal/auth"
	"github.com/dolfly/folio/server/internal/database"
	"github.com/dolfly/folio/server/internal/store"
	"github.com/dolfly/folio/server/internal/tts"
)

// fakeTTSEngine is a scriptable tts.Engine for handler tests.
type fakeTTSEngine struct {
	name   string
	audio  []byte
	format string
	err    error
	calls  int
}

func (f *fakeTTSEngine) Name() string { return f.name }

func (f *fakeTTSEngine) Synthesize(_ context.Context, _ string) ([]byte, string, error) {
	f.calls++
	if f.err != nil {
		return nil, "", f.err
	}
	return f.audio, f.format, nil
}

func newTTSTestServer(t *testing.T, voxcpm, edge tts.Engine) *gin.Engine {
	t.Helper()
	gin.SetMode(gin.TestMode)

	db, err := database.Open(":memory:")
	if err != nil {
		t.Fatalf("open database: %v", err)
	}
	t.Cleanup(func() { db.Close() })

	if err := database.Migrate(db); err != nil {
		t.Fatalf("migrate: %v", err)
	}

	srv := NewServer(store.New(db), auth.NewTokenManager(testSecret, time.Hour), newFakeObjectStore())
	return srv.WithTTS(tts.NewChain(voxcpm, edge)).Router()
}

func registerAndToken(t *testing.T, r *gin.Engine, username string) string {
	t.Helper()
	_, reg := register(t, r, username, "password123")
	if reg.Token == "" {
		t.Fatal("no token from register")
	}
	return reg.Token
}

// pollJob waits (briefly) for an async job to reach a terminal state. The
// fake engines answer instantly, so the first poll usually sees the result.
func pollJob(t *testing.T, r *gin.Engine, token, id string) ttsJobView {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		w := doJSON(t, r, http.MethodGet, "/api/tts/jobs/"+id, token, nil)
		var out struct {
			Job ttsJobView `json:"job"`
		}
		decodeBody(t, w, &out)
		if out.Job.Status == "done" || out.Job.Status == "failed" {
			return out.Job
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("job %s did not finish in time", id)
	return ttsJobView{}
}

func TestSynthesizeSyncUsesEdgeTTS(t *testing.T) {
	voxcpm := &fakeTTSEngine{name: "voxcpm", audio: []byte("vox-audio"), format: "audio/wav"}
	edge := &fakeTTSEngine{name: "edge-tts", audio: []byte("edge-audio"), format: "audio/mpeg"}
	r := newTTSTestServer(t, voxcpm, edge)
	token := registerAndToken(t, r, "alice")

	w := doJSON(t, r, http.MethodPost, "/api/tts/synthesize", token, map[string]any{
		"text":               "你好。",
		"allowCloudFallback": true,
	})
	if w.Code != http.StatusOK {
		t.Fatalf("synthesize = %d (body %s)", w.Code, w.Body.String())
	}

	var out struct {
		Audio    string `json:"audio"`
		Format   string `json:"format"`
		Source   string `json:"source"`
		Degraded bool   `json:"degraded"`
	}
	decodeBody(t, w, &out)
	if out.Source != "edge-tts" {
		t.Errorf("source = %q, want edge-tts", out.Source)
	}
	if out.Degraded {
		t.Errorf("degraded = true, want false")
	}
	if out.Format != "audio/mpeg" {
		t.Errorf("format = %q, want audio/mpeg", out.Format)
	}
	audio, err := base64.StdEncoding.DecodeString(out.Audio)
	if err != nil {
		t.Fatalf("decode audio: %v", err)
	}
	if string(audio) != "edge-audio" {
		t.Errorf("audio = %q, want edge-audio", audio)
	}
	if voxcpm.calls != 0 {
		t.Errorf("voxcpm called %d times, want 0 (sync tier never uses VoxCPM)", voxcpm.calls)
	}
}

func TestSynthesizeSyncFallbackDisabled(t *testing.T) {
	r := newTTSTestServer(t,
		&fakeTTSEngine{name: "voxcpm", audio: []byte("vox"), format: "audio/wav"},
		&fakeTTSEngine{name: "edge-tts", audio: []byte("edge"), format: "audio/mpeg"},
	)
	token := registerAndToken(t, r, "alice")

	w := doJSON(t, r, http.MethodPost, "/api/tts/synthesize", token, map[string]any{
		"text":               "你好。",
		"allowCloudFallback": false,
	})
	if w.Code != http.StatusConflict {
		t.Fatalf("synthesize = %d, want 409 (body %s)", w.Code, w.Body.String())
	}
	var out struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	decodeBody(t, w, &out)
	if out.Error.Code != "cloud_fallback_disabled" {
		t.Errorf("error.code = %q, want cloud_fallback_disabled", out.Error.Code)
	}
}

func TestSynthesizeSyncValidation(t *testing.T) {
	r := newTTSTestServer(t,
		&fakeTTSEngine{name: "voxcpm", audio: []byte("vox"), format: "audio/wav"},
		&fakeTTSEngine{name: "edge-tts", audio: []byte("edge"), format: "audio/mpeg"},
	)
	token := registerAndToken(t, r, "alice")

	long := make([]rune, maxSyncTextLen+1)
	for i := range long {
		long[i] = '字'
	}

	tests := []struct {
		name string
		body map[string]any
		want int
	}{
		{"empty text", map[string]any{"text": "", "allowCloudFallback": true}, http.StatusBadRequest},
		{"missing text", map[string]any{"allowCloudFallback": true}, http.StatusBadRequest},
		{"too long", map[string]any{"text": string(long), "allowCloudFallback": true}, http.StatusBadRequest},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			w := doJSON(t, r, http.MethodPost, "/api/tts/synthesize", token, tt.body)
			if w.Code != tt.want {
				t.Fatalf("synthesize = %d, want %d (body %s)", w.Code, tt.want, w.Body.String())
			}
		})
	}
}

func TestTTSRequiresAuth(t *testing.T) {
	r := newTTSTestServer(t,
		&fakeTTSEngine{name: "voxcpm", audio: []byte("vox"), format: "audio/wav"},
		&fakeTTSEngine{name: "edge-tts", audio: []byte("edge"), format: "audio/mpeg"},
	)

	for _, tc := range []struct{ method, path string }{
		{http.MethodPost, "/api/tts/synthesize"},
		{http.MethodPost, "/api/tts/jobs"},
		{http.MethodGet, "/api/tts/jobs/tts-1"},
	} {
		w := doJSON(t, r, tc.method, tc.path, "", nil)
		if w.Code != http.StatusUnauthorized {
			t.Errorf("%s %s without token = %d, want 401", tc.method, tc.path, w.Code)
		}
	}
}

func TestTTSUnavailableWithoutChain(t *testing.T) {
	r := newTestServer(t)
	token := registerAndToken(t, r, "alice")

	w := doJSON(t, r, http.MethodPost, "/api/tts/synthesize", token, map[string]any{
		"text":               "你好。",
		"allowCloudFallback": true,
	})
	if w.Code != http.StatusServiceUnavailable {
		t.Fatalf("synthesize = %d, want 503 (body %s)", w.Code, w.Body.String())
	}
}

func TestAsyncJobPrimarySucceeds(t *testing.T) {
	voxcpm := &fakeTTSEngine{name: "voxcpm", audio: []byte("vox-audio"), format: "audio/wav"}
	edge := &fakeTTSEngine{name: "edge-tts", audio: []byte("edge-audio"), format: "audio/mpeg"}
	r := newTTSTestServer(t, voxcpm, edge)
	token := registerAndToken(t, r, "alice")

	w := doJSON(t, r, http.MethodPost, "/api/tts/jobs", token, map[string]any{
		"text":               "第一句。第二句！",
		"allowCloudFallback": true,
	})
	if w.Code != http.StatusAccepted {
		t.Fatalf("submit = %d (body %s)", w.Code, w.Body.String())
	}
	var created struct {
		Job ttsJobView `json:"job"`
	}
	decodeBody(t, w, &created)

	job := pollJob(t, r, token, created.Job.ID)
	if job.Status != "done" {
		t.Fatalf("status = %q, want done (error %+v)", job.Status, job.Error)
	}
	if job.Degraded {
		t.Errorf("degraded = true, want false")
	}
	if len(job.Sentences) != 2 {
		t.Fatalf("sentences = %d, want 2", len(job.Sentences))
	}
	for _, s := range job.Sentences {
		if s.Source != "voxcpm" {
			t.Errorf("sentence %d source = %q, want voxcpm", s.Index, s.Source)
		}
		if s.Degraded {
			t.Errorf("sentence %d degraded = true, want false", s.Index)
		}
	}
	if edge.calls != 0 {
		t.Errorf("edge-tts called %d times, want 0", edge.calls)
	}
}

func TestAsyncJobDegradesToEdgeTTS(t *testing.T) {
	voxcpm := &fakeTTSEngine{name: "voxcpm", audio: []byte("vox"), format: "audio/wav"}
	voxcpm.err = errors.New("health check failed")
	edge := &fakeTTSEngine{name: "edge-tts", audio: []byte("edge-audio"), format: "audio/mpeg"}
	r := newTTSTestServer(t, voxcpm, edge)
	token := registerAndToken(t, r, "alice")

	w := doJSON(t, r, http.MethodPost, "/api/tts/jobs", token, map[string]any{
		"text":               "第一句。第二句！",
		"allowCloudFallback": true,
	})
	var created struct {
		Job ttsJobView `json:"job"`
	}
	decodeBody(t, w, &created)

	job := pollJob(t, r, token, created.Job.ID)
	if job.Status != "done" {
		t.Fatalf("status = %q, want done (error %+v)", job.Status, job.Error)
	}
	if !job.Degraded {
		t.Errorf("degraded = false, want true")
	}
	for _, s := range job.Sentences {
		if s.Source != "edge-tts" {
			t.Errorf("sentence %d source = %q, want edge-tts", s.Index, s.Source)
		}
		if !s.Degraded {
			t.Errorf("sentence %d degraded = false, want true", s.Index)
		}
	}
}

func TestAsyncJobFallbackDisabled(t *testing.T) {
	voxcpm := &fakeTTSEngine{name: "voxcpm", audio: []byte("vox"), format: "audio/wav"}
	voxcpm.err = errors.New("timeout")
	edge := &fakeTTSEngine{name: "edge-tts", audio: []byte("edge"), format: "audio/mpeg"}
	r := newTTSTestServer(t, voxcpm, edge)
	token := registerAndToken(t, r, "alice")

	w := doJSON(t, r, http.MethodPost, "/api/tts/jobs", token, map[string]any{
		"text":               "第一句。",
		"allowCloudFallback": false,
	})
	var created struct {
		Job ttsJobView `json:"job"`
	}
	decodeBody(t, w, &created)

	job := pollJob(t, r, token, created.Job.ID)
	if job.Status != "failed" {
		t.Fatalf("status = %q, want failed", job.Status)
	}
	if job.Error == nil || job.Error.Code != "cloud_fallback_disabled" {
		t.Errorf("error = %+v, want code cloud_fallback_disabled", job.Error)
	}
	if edge.calls != 0 {
		t.Errorf("edge-tts called %d times, want 0 (fallback disabled)", edge.calls)
	}
}

func TestAsyncJobIsolation(t *testing.T) {
	r := newTTSTestServer(t,
		&fakeTTSEngine{name: "voxcpm", audio: []byte("vox"), format: "audio/wav"},
		&fakeTTSEngine{name: "edge-tts", audio: []byte("edge"), format: "audio/mpeg"},
	)
	alice := registerAndToken(t, r, "alice")
	bob := registerAndToken(t, r, "bob")

	w := doJSON(t, r, http.MethodPost, "/api/tts/jobs", alice, map[string]any{
		"text":               "第一句。第二句！",
		"allowCloudFallback": true,
	})
	if w.Code != http.StatusAccepted {
		t.Fatalf("submit = %d (body %s)", w.Code, w.Body.String())
	}
	var created struct {
		Job ttsJobView `json:"job"`
	}
	decodeBody(t, w, &created)
	id := created.Job.ID
	if id == "" {
		t.Fatal("empty job id")
	}
	// The id is random 128-bit hex (32 chars), not a guessable "tts-N".
	if len(id) != 32 {
		t.Errorf("job id %q has length %d, want 32 (unpredictable)", id, len(id))
	}

	// Another user must not read Alice's job: the same 404 as a missing job,
	// so the response does not even reveal that the job exists (DO-843 #3).
	w = doJSON(t, r, http.MethodGet, "/api/tts/jobs/"+id, bob, nil)
	if w.Code != http.StatusNotFound {
		t.Fatalf("bob reading alice's job = %d, want 404 (body %s)", w.Code, w.Body.String())
	}

	// Alice can still poll her own job to a terminal state.
	job := pollJob(t, r, alice, id)
	if job.Status != "done" {
		t.Fatalf("status = %q, want done (error %+v)", job.Status, job.Error)
	}
}

func TestGetTTSJobNotFound(t *testing.T) {
	r := newTTSTestServer(t,
		&fakeTTSEngine{name: "voxcpm", audio: []byte("vox"), format: "audio/wav"},
		&fakeTTSEngine{name: "edge-tts", audio: []byte("edge"), format: "audio/mpeg"},
	)
	token := registerAndToken(t, r, "alice")

	w := doJSON(t, r, http.MethodGet, "/api/tts/jobs/tts-9999", token, nil)
	if w.Code != http.StatusNotFound {
		t.Fatalf("get unknown job = %d, want 404 (body %s)", w.Code, w.Body.String())
	}
}
