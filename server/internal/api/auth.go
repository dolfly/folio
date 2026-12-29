package api

import (
	"database/sql"
	"errors"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"

	"github.com/dolfly/folio/server/internal/auth"
	"github.com/dolfly/folio/server/internal/store"
)

// credentialsRequest is the shared body of /auth/register and /auth/login.
type credentialsRequest struct {
	Username string `json:"username"`
	Password string `json:"password"`
}

// userResponse is the user shape exposed to clients (never the password hash).
type userResponse struct {
	ID        int64  `json:"id"`
	Username  string `json:"username"`
	CreatedAt string `json:"createdAt"`
}

func publicUser(u store.User) userResponse {
	return userResponse{ID: u.ID, Username: u.Username, CreatedAt: u.CreatedAt}
}

func (s *Server) register(c *gin.Context) {
	var req credentialsRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		writeError(c, http.StatusBadRequest, "invalid_request", "username and password are required")
		return
	}
	username := strings.TrimSpace(req.Username)
	if err := validateUsername(username); err != nil {
		writeError(c, http.StatusBadRequest, "invalid_username", err.Error())
		return
	}
	if err := validatePassword(req.Password); err != nil {
		writeError(c, http.StatusBadRequest, "invalid_password", err.Error())
		return
	}

	hash, err := auth.HashPassword(req.Password)
	if err != nil {
		writeError(c, http.StatusInternalServerError, "internal", "failed to hash password")
		return
	}

	user, err := s.store.CreateUser(c.Request.Context(), store.CreateUserParams{
		Username:     username,
		PasswordHash: hash,
	})
	if err != nil {
		if isUniqueViolation(err) {
			writeError(c, http.StatusConflict, "username_taken", "username is already taken")
			return
		}
		writeError(c, http.StatusInternalServerError, "internal", "failed to create user")
		return
	}

	s.respondWithToken(c, user, http.StatusCreated)
}

func (s *Server) login(c *gin.Context) {
	var req credentialsRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		writeError(c, http.StatusBadRequest, "invalid_request", "username and password are required")
		return
	}
	username := strings.TrimSpace(req.Username)

	user, err := s.store.GetUserByUsername(c.Request.Context(), username)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			// Same message whether the user is unknown or the password is
			// wrong: don't let an attacker enumerate accounts.
			writeError(c, http.StatusUnauthorized, "invalid_credentials", "invalid username or password")
			return
		}
		writeError(c, http.StatusInternalServerError, "internal", "failed to look up user")
		return
	}
	if !auth.CheckPassword(user.PasswordHash, req.Password) {
		writeError(c, http.StatusUnauthorized, "invalid_credentials", "invalid username or password")
		return
	}

	s.respondWithToken(c, user, http.StatusOK)
}

// me returns the authenticated user. It also proves a token is still valid.
func (s *Server) me(c *gin.Context) {
	userID, ok := auth.UserID(c)
	if !ok {
		writeError(c, http.StatusUnauthorized, "unauthorized", "missing or invalid token")
		return
	}
	user, err := s.store.GetUserByID(c.Request.Context(), userID)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			writeError(c, http.StatusUnauthorized, "unauthorized", "user no longer exists")
			return
		}
		writeError(c, http.StatusInternalServerError, "internal", "failed to look up user")
		return
	}
	c.JSON(http.StatusOK, gin.H{"user": publicUser(user)})
}

func (s *Server) respondWithToken(c *gin.Context, user store.User, status int) {
	token, err := s.tokens.Issue(user.ID, user.Username)
	if err != nil {
		writeError(c, http.StatusInternalServerError, "internal", "failed to issue token")
		return
	}
	c.JSON(status, gin.H{"token": token, "user": publicUser(user)})
}

// isUniqueViolation reports whether err is a SQLite UNIQUE-constraint failure,
// which for us means "username already taken" or an upsert race.
func isUniqueViolation(err error) bool {
	return err != nil && strings.Contains(err.Error(), "UNIQUE constraint failed")
}
