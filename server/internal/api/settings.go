package api

import (
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"

	"github.com/gin-gonic/gin"

	"github.com/dolfly/folio/server/internal/auth"
	"github.com/dolfly/folio/server/internal/store"
)

// settingsMap is the flat `folio.*` key/value settings document, the same
// shape js/backup.js writes: every value is a string (localStorage is
// string-only). It round-trips verbatim so a client that wrote it can read
// back exactly what it stored.
type settingsMap map[string]string

// getSettings returns the caller's settings document. A user who has never
// saved settings gets an empty object (200, not 404): there is nothing to
// recover from an absent row.
func (s *Server) getSettings(c *gin.Context) {
	userID, ok := auth.UserID(c)
	if !ok {
		writeError(c, http.StatusUnauthorized, "unauthorized", "missing or invalid token")
		return
	}

	row, err := s.store.GetUserSettings(c.Request.Context(), userID)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			c.JSON(http.StatusOK, gin.H{"settings": settingsMap{}})
			return
		}
		writeError(c, http.StatusInternalServerError, "internal", "failed to read settings")
		return
	}

	settings, err := decodeSettings(row.Settings)
	if err != nil {
		writeError(c, http.StatusInternalServerError, "internal", "stored settings are invalid")
		return
	}
	c.JSON(http.StatusOK, gin.H{"settings": settings, "updatedAt": row.UpdatedAt})
}

// putSettings replaces the caller's settings document wholesale. The client
// owns the whole object, so a PUT is a full overwrite, not a merge.
func (s *Server) putSettings(c *gin.Context) {
	userID, ok := auth.UserID(c)
	if !ok {
		writeError(c, http.StatusUnauthorized, "unauthorized", "missing or invalid token")
		return
	}

	var body struct {
		Settings settingsMap `json:"settings"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		writeError(c, http.StatusBadRequest, "invalid_request", "settings must be a JSON object of string values")
		return
	}
	if body.Settings == nil {
		writeError(c, http.StatusBadRequest, "invalid_request", "settings must be a JSON object of string values")
		return
	}

	raw, err := json.Marshal(body.Settings)
	if err != nil {
		writeError(c, http.StatusBadRequest, "invalid_request", "settings must be JSON-serializable")
		return
	}

	row, err := s.store.UpsertUserSettings(c.Request.Context(), store.UpsertUserSettingsParams{
		UserID:   userID,
		Settings: string(raw),
	})
	if err != nil {
		writeError(c, http.StatusInternalServerError, "internal", "failed to save settings")
		return
	}
	c.JSON(http.StatusOK, gin.H{"settings": body.Settings, "updatedAt": row.UpdatedAt})
}

func decodeSettings(raw string) (settingsMap, error) {
	if raw == "" {
		return settingsMap{}, nil
	}
	var m settingsMap
	if err := json.Unmarshal([]byte(raw), &m); err != nil {
		return nil, err
	}
	return m, nil
}
