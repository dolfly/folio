package api

import (
	"strings"
)

// validateUsername checks the username shape: 3-32 characters from a small,
// safe alphabet. It intentionally avoids exotic characters that would make
// usernames ambiguous across devices or awkward in logs/URLs.
func validateUsername(username string) error {
	if username == "" {
		return errMsg("username must not be empty")
	}
	if len(username) < 3 || len(username) > 32 {
		return errMsg("username must be 3-32 characters")
	}
	for _, r := range username {
		switch {
		case r >= 'a' && r <= 'z':
		case r >= 'A' && r <= 'Z':
		case r >= '0' && r <= '9':
		case r == '-' || r == '_' || r == '.':
		default:
			return errMsg("username may only contain letters, digits, '-', '_' and '.'")
		}
	}
	return nil
}

// validatePassword enforces a minimal length and a hard ceiling (bcrypt only
// uses the first 72 bytes, so longer passwords add nothing but risk).
func validatePassword(password string) error {
	if len(password) < 8 {
		return errMsg("password must be at least 8 characters")
	}
	if len(password) > 72 {
		return errMsg("password must be at most 72 characters")
	}
	return nil
}

type validationError string

func (e validationError) Error() string { return string(e) }

func errMsg(msg string) error { return validationError(strings.TrimSpace(msg)) }
