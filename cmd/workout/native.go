//go:build !js

package main

// What differs from Cloudflare (cloudflare_js.go) when this runs as an
// ordinary program: the database is a file, and requests go out as usual.

import (
	"database/sql"
	"net/http"

	_ "modernc.org/sqlite"
)

var outbound = http.DefaultTransport

var settings = []string{
	"PRAGMA journal_mode = WAL",
	"PRAGMA busy_timeout = 5000",
	"PRAGMA foreign_keys = ON",
}

func connect(path string) (*sql.DB, error) { return sql.Open("sqlite", path) }
