package main

// The parts that are the same wherever the server runs: settings and routes.

import (
	"bytes"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path"
	"strings"
	"time"

	"github.com/SimonSchneider/workout/internal/passkey"
)

type config struct {
	baseURL                        string
	issuer, clientID, clientSecret string        // of the OpenID Connect provider, if any
	passkeys                       *passkey.Site // nil when they are off
	setupCode                      string
}

type app struct {
	db        *sql.DB
	instance  string // identifies this database, see openDB
	baseURL   string
	oidc      *oidc // nil without a provider
	passkeys  *passkey.Site
	setupCode string
	now       func() time.Time
}

func env(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

// loadConfig reads the settings from the environment.
func loadConfig() (config, error) {
	cfg := config{
		baseURL:      strings.TrimRight(os.Getenv("WORKOUT_URL"), "/"),
		issuer:       os.Getenv("WORKOUT_OIDC_ISSUER"),
		clientID:     os.Getenv("WORKOUT_OIDC_CLIENT_ID"),
		clientSecret: os.Getenv("WORKOUT_OIDC_CLIENT_SECRET"),
		setupCode:    strings.TrimSpace(os.Getenv("WORKOUT_SETUP_CODE")),
	}
	if cfg.baseURL == "" {
		return cfg, errors.New("set WORKOUT_URL")
	}
	switch v := env("WORKOUT_PASSKEYS", "off"); v {
	case "off":
	case "on":
		public, err := url.Parse(cfg.baseURL)
		if err != nil {
			return cfg, fmt.Errorf("WORKOUT_URL: %w", err)
		}
		site, err := passkey.NewSite(public)
		if err != nil {
			return cfg, fmt.Errorf("WORKOUT_URL: %w", err)
		}
		cfg.passkeys = &site
	default:
		return cfg, fmt.Errorf("WORKOUT_PASSKEYS must be on or off, not %q", v)
	}
	if cfg.issuer == "" != (cfg.clientID == "") || cfg.issuer == "" && cfg.passkeys == nil {
		return cfg, errors.New("set WORKOUT_OIDC_ISSUER and WORKOUT_OIDC_CLIENT_ID, or only WORKOUT_PASSKEYS=on")
	}
	if n := len(cfg.setupCode); n > 0 && n < minSetupCode {
		// Nothing else keeps strangers from trying codes.
		return cfg, fmt.Errorf("WORKOUT_SETUP_CODE must have at least %d characters", minSetupCode)
	}
	return cfg, nil
}

func newApp(cfg config, db *sql.DB, instance string) *app {
	a := &app{
		db:        db,
		instance:  instance,
		baseURL:   strings.TrimRight(cfg.baseURL, "/"),
		passkeys:  cfg.passkeys,
		setupCode: cfg.setupCode,
		now:       time.Now,
	}
	if cfg.issuer != "" {
		a.oidc = &oidc{
			issuer:       strings.TrimRight(cfg.issuer, "/"),
			clientID:     cfg.clientID,
			clientSecret: cfg.clientSecret,
			redirectURL:  a.baseURL + "/auth/callback",
			http:         &http.Client{Timeout: 10 * time.Second, Transport: outbound},
		}
	}
	return a
}

func (a *app) handler(web fs.FS) http.Handler {
	mux := http.NewServeMux()
	if a.oidc != nil {
		mux.HandleFunc("GET /auth/provider", a.login)
		mux.HandleFunc("GET /auth/callback", a.callback)
	}
	if a.passkeys != nil {
		mux.HandleFunc("GET /auth/login", authPage)
		a.passkeyRoutes(mux)
	} else {
		mux.HandleFunc("GET /auth/login", a.login)
	}
	mux.HandleFunc("GET /auth/account", authPage)
	mux.HandleFunc("GET /auth/auth.js", authScript)
	mux.HandleFunc("GET /auth/account.json", answer(a.account))
	mux.HandleFunc("POST /auth/logout", a.logout)
	mux.HandleFunc("POST /api/sync", a.sync)
	mux.Handle("GET /", static(web))
	// Refuses state-changing requests that come from other sites.
	return http.NewCrossOriginProtection().Handler(mux)
}

// static serves the embedded web app. Every answer carries an ETag, so the
// service worker's background refresh costs a 304 when nothing has changed.
func static(web fs.FS) http.Handler {
	_ = mime.AddExtensionType(".webmanifest", "application/manifest+json")
	type file struct {
		body []byte
		etag string
	}
	files := map[string]file{}
	err := fs.WalkDir(web, ".", func(name string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		body, err := fs.ReadFile(web, name)
		if err != nil {
			return err
		}
		sum := sha256.Sum256(body)
		files[name] = file{body, `"` + hex.EncodeToString(sum[:8]) + `"`}
		return nil
	})
	if err != nil {
		log.Fatalf("read web files: %v", err)
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		name := strings.TrimPrefix(path.Clean(r.URL.Path), "/")
		if name == "" {
			name = "index.html"
		}
		f, ok := files[name]
		if !ok {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Cache-Control", "no-cache")
		w.Header().Set("ETag", f.etag)
		http.ServeContent(w, r, name, time.Time{}, bytes.NewReader(f.body))
	})
}
