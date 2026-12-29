// Package api wires the HTTP routes to the store and auth layers.
package api

import (
	"github.com/gin-gonic/gin"

	"github.com/dolfly/folio/server/internal/auth"
	"github.com/dolfly/folio/server/internal/storage"
	"github.com/dolfly/folio/server/internal/store"
)

// Server carries the dependencies the HTTP handlers need.
type Server struct {
	store   store.Querier
	tokens  *auth.TokenManager
	objects storage.ObjectStore
}

// NewServer builds a Server from the data layer, token manager, and object
// store. objects must not be nil: book upload/download depend on it.
func NewServer(q store.Querier, tm *auth.TokenManager, objects storage.ObjectStore) *Server {
	return &Server{store: q, tokens: tm, objects: objects}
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
				books.GET("/:id", s.getBook)
				books.PATCH("/:id", s.updateBook)
				books.DELETE("/:id", s.deleteBook)
				books.GET("/:id/content", s.downloadBook)
			}
		}
	}
	return r
}
