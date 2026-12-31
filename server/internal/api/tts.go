package api

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"unicode/utf8"

	"github.com/gin-gonic/gin"

	"github.com/dolfly/folio/server/internal/auth"
	"github.com/dolfly/folio/server/internal/tts"
)

// maxSyncTextLen caps the synchronous tier's input. The sync tier is for a
// short sentence that should come back in near-real-time; a long chapter goes
// through the asynchronous job endpoint instead.
const maxSyncTextLen = 200

// maxAsyncTextLen caps the asynchronous tier's input so a single job cannot
// consume unbounded memory or synthesis time. The reader sends a chapter at
// most, and the server splits it into sentences before synthesis.
const maxAsyncTextLen = 20000

// synthesizeTTS handles the synchronous tier: one short sentence → audio from
// edge-tts (the only engine fast enough for real time), with the source and
// degradation marker in the response.
//
//	POST /api/tts/synthesize  {"text": "...", "allowCloudFallback": true}
func (s *Server) synthesizeTTS(c *gin.Context) {
	if s.tts == nil {
		writeError(c, http.StatusServiceUnavailable, "tts_unavailable", "tts is not configured")
		return
	}
	if _, ok := auth.UserID(c); !ok {
		writeError(c, http.StatusUnauthorized, "unauthorized", "missing or invalid token")
		return
	}

	var req struct {
		Text               string `json:"text"`
		AllowCloudFallback bool   `json:"allowCloudFallback"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		writeError(c, http.StatusBadRequest, "invalid_request", "body must be a JSON object with text and allowCloudFallback")
		return
	}
	text := strings.TrimSpace(req.Text)
	if text == "" {
		writeError(c, http.StatusBadRequest, "invalid_request", "text must not be empty")
		return
	}
	if n := utf8.RuneCountInString(text); n > maxSyncTextLen {
		writeError(c, http.StatusBadRequest, "text_too_long", fmt.Sprintf("text is %d characters; the synchronous tier is limited to %d — use the async job for longer text", n, maxSyncTextLen))
		return
	}

	res, err := s.tts.SynthesizeSync(c.Request.Context(), text, req.AllowCloudFallback)
	if err != nil {
		writeTTSFailure(c, err)
		return
	}

	c.JSON(http.StatusOK, gin.H{
		"audio":    base64.StdEncoding.EncodeToString(res.Audio),
		"format":   res.Format,
		"source":   string(res.Source),
		"degraded": res.Degraded,
	})
}

// submitTTSJob handles the asynchronous tier: long text → a background job
// that synthesises the text sentence by sentence (VoxCPM first, edge-tts
// fallback) and is polled for the result.
//
//	POST /api/tts/jobs  {"text": "...", "allowCloudFallback": false}
func (s *Server) submitTTSJob(c *gin.Context) {
	if s.tts == nil || s.jobs == nil {
		writeError(c, http.StatusServiceUnavailable, "tts_unavailable", "tts is not configured")
		return
	}
	if _, ok := auth.UserID(c); !ok {
		writeError(c, http.StatusUnauthorized, "unauthorized", "missing or invalid token")
		return
	}

	var req struct {
		Text               string `json:"text"`
		AllowCloudFallback bool   `json:"allowCloudFallback"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		writeError(c, http.StatusBadRequest, "invalid_request", "body must be a JSON object with text and allowCloudFallback")
		return
	}
	text := strings.TrimSpace(req.Text)
	if text == "" {
		writeError(c, http.StatusBadRequest, "invalid_request", "text must not be empty")
		return
	}
	if n := utf8.RuneCountInString(text); n > maxAsyncTextLen {
		writeError(c, http.StatusBadRequest, "text_too_long", fmt.Sprintf("text is %d characters; the async tier is limited to %d", n, maxAsyncTextLen))
		return
	}

	job := s.jobs.submit(text, req.AllowCloudFallback)
	c.JSON(http.StatusAccepted, gin.H{"job": jobView(job)})
}

// getTTSJob polls an asynchronous job's status and, when done, its per-sentence
// results with provenance.
//
//	GET /api/tts/jobs/:id
func (s *Server) getTTSJob(c *gin.Context) {
	if s.jobs == nil {
		writeError(c, http.StatusServiceUnavailable, "tts_unavailable", "tts is not configured")
		return
	}
	if _, ok := auth.UserID(c); !ok {
		writeError(c, http.StatusUnauthorized, "unauthorized", "missing or invalid token")
		return
	}

	job := s.jobs.get(c.Param("id"))
	if job == nil {
		writeError(c, http.StatusNotFound, "not_found", "tts job not found")
		return
	}
	c.JSON(http.StatusOK, gin.H{"job": jobView(job)})
}

// writeTTSFailure maps a synthesis error to the API's error envelope without
// leaking the sentence or upstream internals. ErrFallbackDisabled is a loud,
// distinct code the frontend can surface ("内容会离开本机" needs consent);
// every other failure is a generic 502 so callers know synthesis did not
// silently succeed.
func writeTTSFailure(c *gin.Context, err error) {
	if errors.Is(err, tts.ErrFallbackDisabled) {
		writeError(c, http.StatusConflict, "cloud_fallback_disabled", "cloud synthesis needs the 云端兜底 switch, which is off")
		return
	}
	writeError(c, http.StatusBadGateway, "tts_failed", "tts synthesis failed")
}

// ---- asynchronous job store -------------------------------------------------

// ttsJobView is the JSON shape of a job, read under the job's own lock.
type ttsJobView struct {
	ID        string        `json:"id"`
	Status    string        `json:"status"`
	Degraded  bool          `json:"degraded,omitempty"`
	Error     *ttsJobError  `json:"error,omitempty"`
	Sentences []ttsSentence `json:"sentences,omitempty"`
}

// ttsJobError mirrors the API's error envelope for a failed job.
type ttsJobError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

type ttsSentence struct {
	Index    int    `json:"index"`
	Text     string `json:"text"`
	Source   string `json:"source"`
	Degraded bool   `json:"degraded"`
	Format   string `json:"format"`
	Audio    string `json:"audio"` // base64-encoded audio bytes
}

type ttsJob struct {
	mu        sync.Mutex
	id        string
	status    string
	degraded  bool
	errCode   string
	errMsg    string
	sentences []ttsSentence
}

func jobView(j *ttsJob) ttsJobView {
	j.mu.Lock()
	defer j.mu.Unlock()
	view := ttsJobView{
		ID:        j.id,
		Status:    j.status,
		Degraded:  j.degraded,
		Sentences: j.sentences,
	}
	if j.status == "failed" {
		view.Error = &ttsJobError{Code: j.errCode, Message: j.errMsg}
	}
	return view
}

// ttsJobManager holds in-memory asynchronous synthesis jobs. Jobs are lost on
// restart — acceptable for a first implementation of the batch tier, and the
// audio it produces is transient by design (it is never re-distributed).
type ttsJobManager struct {
	chain *tts.Chain
	mu    sync.Mutex
	seq   atomic.Int64
	jobs  map[string]*ttsJob
}

func newTTSJobManager(chain *tts.Chain) *ttsJobManager {
	return &ttsJobManager{chain: chain, jobs: map[string]*ttsJob{}}
}

func (m *ttsJobManager) submit(text string, allowFallback bool) *ttsJob {
	job := &ttsJob{id: fmt.Sprintf("tts-%d", m.seq.Add(1)), status: "pending"}
	m.mu.Lock()
	m.jobs[job.id] = job
	m.mu.Unlock()

	go m.run(job, text, allowFallback)
	return job
}

func (m *ttsJobManager) get(id string) *ttsJob {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.jobs[id]
}

// run synthesises every sentence of text and records the result on the job.
// A single failing sentence fails the whole job (there is no point returning a
// partially-silent chapter), and the failure carries the reason so the caller
// never has to guess whether it succeeded.
func (m *ttsJobManager) run(job *ttsJob, text string, allowFallback bool) {
	job.mu.Lock()
	job.status = "running"
	job.mu.Unlock()

	sentences := tts.SplitSentences(text)
	if len(sentences) == 0 {
		job.fail("invalid_request", "text contains no sentences")
		return
	}

	results := make([]ttsSentence, 0, len(sentences))
	degraded := false
	for i, s := range sentences {
		res, err := m.chain.SynthesizeAsync(context.Background(), s, allowFallback)
		if err != nil {
			if errors.Is(err, tts.ErrFallbackDisabled) {
				job.fail("cloud_fallback_disabled", "cloud synthesis needs the 云端兜底 switch, which is off")
			} else {
				job.fail("tts_failed", "tts synthesis failed")
			}
			return
		}
		if res.Degraded {
			degraded = true
		}
		results = append(results, ttsSentence{
			Index:    i,
			Text:     s,
			Source:   string(res.Source),
			Degraded: res.Degraded,
			Format:   res.Format,
			Audio:    base64.StdEncoding.EncodeToString(res.Audio),
		})
	}

	job.mu.Lock()
	job.status = "done"
	job.degraded = degraded
	job.sentences = results
	job.mu.Unlock()
}

func (j *ttsJob) fail(code, msg string) {
	j.mu.Lock()
	j.status = "failed"
	j.errCode = code
	j.errMsg = msg
	j.mu.Unlock()
}
