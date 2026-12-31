// Package api wires the HTTP routes to the store and auth layers.
package api

import (
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"

	"github.com/gin-gonic/gin"

	"github.com/dolfly/folio/server/internal/auth"
	"github.com/dolfly/folio/server/internal/storage"
	"github.com/dolfly/folio/server/internal/store"
	"github.com/dolfly/folio/server/internal/tts"
)

// Server carries the dependencies the HTTP handlers need.
type Server struct {
	store     store.Querier
	tokens    *auth.TokenManager
	objects   storage.ObjectStore
	staticDir string
	tts       *tts.Chain
	jobs      *ttsJobManager
}

// NewServer builds a Server from the data layer, token manager, and object
// store. objects must not be nil: book upload/download depend on it.
func NewServer(q store.Querier, tm *auth.TokenManager, objects storage.ObjectStore) *Server {
	return &Server{store: q, tokens: tm, objects: objects}
}

// WithStaticDir enables serving dir (the built SPA's dist/) at "/" with an SPA
// fallback to index.html, so the single-container deploy can host the page and
// the API from one process. Empty (the default) keeps the API-only behaviour
// the desktop shell relies on, where the SPA is embedded in the shell.
func (s *Server) WithStaticDir(dir string) *Server {
	s.staticDir = dir
	return s
}

// WithTTS enables the cloud TTS endpoints (/api/tts/*) with the given
// degradation chain. Without it the endpoints answer 503, which keeps the
// server's existing tests and a TTS-less deployment working unchanged.
func (s *Server) WithTTS(chain *tts.Chain) *Server {
	s.tts = chain
	s.jobs = newTTSJobManager(chain)
	return s
}

// Router assembles the gin engine with all routes and middleware.
func (s *Server) Router() *gin.Engine {
	r := gin.New()
	// Trust no proxy headers by default: behind a reverse proxy the operator
	// (KO, at deploy time) can set GIN_TRUSTED_PROXIES or call SetTrustedProxies.
	_ = r.SetTrustedProxies(nil)
	r.Use(gin.Recovery())

	api := r.Group("/api")
	{
		authGroup := api.Group("/auth")
		{
			authGroup.POST("/register", s.register)
			authGroup.POST("/login", s.login)
		}

		authed := api.Group("", s.tokens.Middleware())
		{
			authed.GET("/me", s.me)
			authed.GET("/settings", s.getSettings)
			authed.PUT("/settings", s.putSettings)

			books := authed.Group("/books")
			{
				books.POST("", s.createBook)
				books.GET("", s.listBooks)
				books.GET("/sync/manifest", s.listBookManifest)
				books.PUT("/sync/manifest", s.putBookManifest)
				books.GET("/:id", s.getBook)
				books.PATCH("/:id", s.updateBook)
				books.DELETE("/:id", s.deleteBook)
				books.GET("/:id/content", s.downloadBook)
				books.GET("/:id/state", s.getBookState)
				books.PUT("/:id/state", s.putBookState)
				books.PATCH("/:id/state", s.patchBookState)
				books.GET("/:id/assets", s.listBookAssets)
				books.PUT("/:id/assets/:kind", s.uploadBookAsset)
				books.GET("/:id/assets/:kind", s.downloadBookAsset)
			}

			ttsGroup := authed.Group("/tts")
			{
				ttsGroup.POST("/synthesize", s.synthesizeTTS)
				ttsGroup.POST("/jobs", s.submitTTSJob)
				ttsGroup.GET("/jobs/:id", s.getTTSJob)
			}
		}
	}

	if s.staticDir != "" {
		s.mountStatic(r)
	}
	return r
}

// mountStatic serves the SPA from s.staticDir at "/", falling back to
// index.html for any non-file path so the client-side router (history mode)
// handles deep links. The /api subtree is never served from disk: unmatched
// /api/* paths keep the server's JSON 404, so a misrouted API call fails
// loudly instead of returning an HTML page.
func (s *Server) mountStatic(r *gin.Engine) {
	dir := s.staticDir
	fileServer := http.FileServer(http.Dir(dir))
	r.NoRoute(func(c *gin.Context) {
		p := c.Request.URL.Path
		if p == "/api" || strings.HasPrefix(p, "/api/") {
			writeError(c, http.StatusNotFound, "not_found", "not found")
			return
		}

		// Serve a real file (asset, icon, font, …) when it exists; otherwise
		// hand back index.html so the SPA router can resolve the route.
		rel := strings.TrimPrefix(path.Clean(p), "/")
		full := filepath.Join(dir, filepath.FromSlash(rel))
		if info, err := os.Stat(full); err == nil && !info.IsDir() {
			fileServer.ServeHTTP(c.Writer, c.Request)
			return
		}
		http.ServeFile(c.Writer, c.Request, filepath.Join(dir, "index.html"))
	})
}
