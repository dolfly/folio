package api

import "github.com/gin-gonic/gin"

// writeError emits the server's single error envelope:
//
//	{"error": {"code": "...", "message": "..."}}
func writeError(c *gin.Context, status int, code, message string) {
	c.JSON(status, gin.H{
		"error": gin.H{"code": code, "message": message},
	})
}
