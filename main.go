// Folio desktop: a MyGo shell that embeds the Vue 3 + Vite SPA built by
// `npm run build` (see mygo.json) and proxies the SPA's `folio://api/`
// requests to the gin server (DO-784) at FOLIO_SERVER_URL.
//
// The SPA stays the single source of UI (no second, native UI), and it talks
// to the server over HTTP exactly as the web build does; only the API base
// URL differs (`folio://localhost/api` here, `http://server/api` there). The
// page source and the API both live under the app's own `folio://` scheme
// (dolfly 2026-12-29: 桌面端统一到 folio://，api 对应 folio://api/): the shell
// sets the frontend scheme to `folio`, and newFolioHandler serves the SPA
// itself while forwarding `/api/*` to the server.
package main

import (
	"log"
	"os"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/protocol"
)

func main() {
	serverURL := os.Getenv("FOLIO_SERVER_URL")
	if serverURL == "" {
		serverURL = "http://127.0.0.1:8080"
	}

	proxy, err := newAPIProxy(serverURL)
	if err != nil {
		log.Fatalf("folio: invalid FOLIO_SERVER_URL %q: %v", serverURL, err)
	}

	// Serve the page and the API under folio://: the window's "/" resolves
	// against the frontend scheme, so set it before creating the window.
	mygo.SetFrontendScheme("folio")

	// Register before the window so the page can fetch folio://api/… as soon
	// as it loads. newFolioHandler routes /api/* to the server and serves the
	// embedded SPA for everything else.
	if err := protocol.Handle("folio", newFolioHandler(proxy)); err != nil {
		log.Fatalf("folio: register scheme: %v", err)
	}

	mygo.App.WhenReady(func() {
		mygo.NewWindow(mygo.WindowOptions{
			Title:           "Folio",
			Width:           1280,
			Height:          800,
			MinWidth:        640,
			MinHeight:       480,
			BackgroundColor: "light-dark(#f5f0e8, #1a1714)",
			StateKey:        "main",
			URL:             "/",
		})
	})

	if err := mygo.App.Run(); err != nil {
		log.Fatal(err)
	}
}
