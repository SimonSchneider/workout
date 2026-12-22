// Command workout is the whole backend in one binary: it serves the web app
// (compiled in), signs people in through an OpenID Connect provider, and
// keeps each person's records in a SQLite file so their devices stay in step.
//
// Configuration is by environment variable:
//
//	WORKOUT_URL                 public address, e.g. https://workout.example.com (required)
//	WORKOUT_OIDC_ISSUER         the provider's issuer URL (required)
//	WORKOUT_OIDC_CLIENT_ID      (required)
//	WORKOUT_OIDC_CLIENT_SECRET  leave empty for a public client (PKCE only)
//	WORKOUT_ADDR                listen address, default :8080
//	WORKOUT_DB                  database file, default workout.db
//
// "workout backup FILE" writes a snapshot of WORKOUT_DB to FILE instead, also
// while a server is running on it. It needs none of the other variables.
//
// Register <WORKOUT_URL>/auth/callback as the redirect URI at the provider.
package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"io/fs"
	"log"
	"mime"
	"net/http"
	"os"
	"os/signal"
	"path"
	"strings"
	"syscall"
	"time"

	workout "github.com/SimonSchneider/workout"
)

type config struct {
	addr, dbPath, baseURL          string
	issuer, clientID, clientSecret string
}

type app struct {
	db       *sql.DB
	instance string // identifies this database, see openDB
	baseURL  string
	oidc     *oidc
	now      func() time.Time
}

func main() {
	cfg := config{
		addr:         env("WORKOUT_ADDR", ":8080"),
		dbPath:       env("WORKOUT_DB", "workout.db"),
		baseURL:      os.Getenv("WORKOUT_URL"),
		issuer:       os.Getenv("WORKOUT_OIDC_ISSUER"),
		clientID:     os.Getenv("WORKOUT_OIDC_CLIENT_ID"),
		clientSecret: os.Getenv("WORKOUT_OIDC_CLIENT_SECRET"),
	}
	if args := os.Args[1:]; len(args) > 0 {
		if len(args) != 2 || args[0] != "backup" {
			log.Fatal("usage: workout               run the server\n       workout backup FILE   write a snapshot of the database to FILE")
		}
		if err := backupDB(cfg.dbPath, args[1]); err != nil {
			log.Fatalf("backup: %v", err)
		}
		log.Printf("workout: backed up %s to %s", cfg.dbPath, args[1])
		return
	}
	if cfg.baseURL == "" || cfg.issuer == "" || cfg.clientID == "" {
		log.Fatal("set WORKOUT_URL, WORKOUT_OIDC_ISSUER and WORKOUT_OIDC_CLIENT_ID (see README.md)")
	}
	db, instance, err := openDB(cfg.dbPath)
	if err != nil {
		log.Fatal(err)
	}
	server := &http.Server{
		Addr:              cfg.addr,
		Handler:           newApp(cfg, db, instance, workout.Web),
		ReadHeaderTimeout: 10 * time.Second,
	}
	// On Ctrl-C or "docker stop": finish requests in flight, then close the
	// database so nothing is left in its write-ahead log.
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	go func() {
		<-ctx.Done()
		wait, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		server.Shutdown(wait)
	}()

	log.Printf("workout: listening on %s, public address %s", cfg.addr, cfg.baseURL)
	if err := server.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
		db.Close()
		log.Fatal(err)
	}
	if err := db.Close(); err != nil {
		log.Fatal(err)
	}
	log.Print("workout: stopped")
}

func env(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

func newApp(cfg config, db *sql.DB, instance string, web fs.FS) http.Handler {
	baseURL := strings.TrimRight(cfg.baseURL, "/")
	a := &app{
		db:       db,
		instance: instance,
		baseURL:  baseURL,
		now:      time.Now,
		oidc: &oidc{
			issuer:       strings.TrimRight(cfg.issuer, "/"),
			clientID:     cfg.clientID,
			clientSecret: cfg.clientSecret,
			redirectURL:  baseURL + "/auth/callback",
			http:         &http.Client{Timeout: 10 * time.Second},
		},
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /auth/login", a.login)
	mux.HandleFunc("GET /auth/callback", a.callback)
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
