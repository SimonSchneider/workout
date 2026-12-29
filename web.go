// Package workout holds the web app's files so the server can compile them
// into its binary. This file sits next to them because go:embed cannot reach
// outside its own directory. Everything under src/ is included automatically.
package workout

import "embed"

//go:embed index.html styles.css dashboard.css sw.js manifest.webmanifest icon.svg icon-180.png icon-192.png icon-512.png src startup
var Web embed.FS
