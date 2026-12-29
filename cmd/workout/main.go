//go:build !js

// Command workout is the whole backend in one binary: it serves the web app
// (compiled in), signs people in with a passkey or through an OpenID Connect
// provider, and keeps each person's records in a SQLite file so their devices
// stay in step. main_js.go runs the same on Cloudflare.
//
// Configuration is by environment variable:
//
//	WORKOUT_URL                 public address, e.g. https://workout.example.com (required)
//	WORKOUT_OIDC_ISSUER         the provider's issuer URL (required without passkeys)
//	WORKOUT_OIDC_CLIENT_ID      (required without passkeys)
//	WORKOUT_OIDC_CLIENT_SECRET  leave empty for a public client (PKCE only)
//	WORKOUT_PASSKEYS            "on" to let people sign in with a passkey
//	WORKOUT_SIGNUP              who can create an account with a passkey: "open" for anyone (default), or "invite"
//	WORKOUT_ADDR                listen address, default :8080
//	WORKOUT_DB                  database file, default workout.db
//
// "workout backup FILE" writes a snapshot of WORKOUT_DB to FILE instead, also
// while a server is running on it. It needs none of the other variables.
//
// "workout recover NAME" makes a link that lets someone who lost their passkeys
// add a new one. It needs the same variables as the server.
//
// Register <WORKOUT_URL>/auth/callback as the redirect URI at the provider.
package main

import (
	"context"
	"errors"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	workout "github.com/SimonSchneider/workout"
)

const usage = `usage: workout                 run the server
       workout backup FILE     write a snapshot of the database to FILE
       workout recover NAME    make a link that adds a passkey to NAME's account`

func main() {
	addr, dbPath := env("WORKOUT_ADDR", ":8080"), env("WORKOUT_DB", "workout.db")
	args := os.Args[1:]
	if len(args) != 0 && (len(args) != 2 || args[0] != "backup" && args[0] != "recover") {
		log.Fatal(usage)
	}
	if len(args) > 0 && args[0] == "backup" {
		if err := backupDB(dbPath, args[1]); err != nil {
			log.Fatalf("backup: %v", err)
		}
		log.Printf("workout: backed up %s to %s", dbPath, args[1])
		return
	}
	cfg, err := loadConfig()
	if err != nil {
		log.Fatalf("%v (see README.md)", err)
	}
	db, instance, err := openDB(dbPath)
	if err != nil {
		log.Fatal(err)
	}
	a := newApp(cfg, db, instance)
	if len(args) > 0 {
		text, err := a.recover(context.Background(), args[1])
		db.Close()
		if err != nil {
			log.Fatalf("recover: %v", err)
		}
		log.Print(text)
		return
	}
	server := &http.Server{
		Addr:              addr,
		Handler:           a.handler(workout.Web),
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

	log.Printf("workout: listening on %s, public address %s", addr, cfg.baseURL)
	if err := server.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
		db.Close()
		log.Fatal(err)
	}
	if err := db.Close(); err != nil {
		log.Fatal(err)
	}
	log.Print("workout: stopped")
}
