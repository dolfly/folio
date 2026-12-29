module github.com/dolfly/folio

go 1.27.3

require github.com/egoist/mygo v1.0.0-beta.18-fix.1

// DO-792: the desktop shell uses the dolfly/mygo fork, whose fix version adds
// SetFrontendScheme and FrontendFS so the page source can live under folio://
// (the fork keeps the upstream module path; main mirrors upstream, dev is the
// release line).
replace github.com/egoist/mygo => github.com/dolfly/mygo v1.0.0-beta.18-fix.1

require (
	github.com/cloudflare/circl v1.6.2 // indirect
	github.com/ebitengine/purego v0.11.1 // indirect
	golang.org/x/crypto v0.57.0 // indirect
	golang.org/x/image v0.46.0 // indirect
	golang.org/x/sys v0.50.0 // indirect
	golang.org/x/text v0.43.0 // indirect
)
