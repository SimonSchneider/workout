package main

import (
	"crypto/rand"
	"database/sql"
	"encoding/base64"
	"fmt"

	_ "modernc.org/sqlite"
)

const schema = `
CREATE TABLE IF NOT EXISTS meta (
	key   TEXT PRIMARY KEY,
	value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS users (
	id     INTEGER PRIMARY KEY,
	issuer TEXT NOT NULL,
	sub    TEXT NOT NULL,
	name   TEXT NOT NULL DEFAULT '',
	UNIQUE (issuer, sub)
);
CREATE TABLE IF NOT EXISTS sessions (
	token_hash BLOB PRIMARY KEY,
	user_id    INTEGER NOT NULL REFERENCES users(id),
	expires_at INTEGER NOT NULL
);
-- One row per record per user. seq grows with every accepted write, so
-- "everything after seq N" is what a client has not seen yet.
CREATE TABLE IF NOT EXISTS records (
	user_id    INTEGER NOT NULL REFERENCES users(id),
	id         TEXT NOT NULL,
	updated_at REAL NOT NULL,
	deleted    INTEGER NOT NULL,
	seq        INTEGER NOT NULL,
	data       TEXT NOT NULL,
	PRIMARY KEY (user_id, id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS records_seq ON records (user_id, seq);
`

// openDB opens (and if needed creates) the database. It returns the
// database's instance id: a random value made once per database file, so a
// client can tell when it is talking to a different or recreated server.
func openDB(path string) (*sql.DB, string, error) {
	db, err := sql.Open("sqlite", path)
	if err != nil {
		return nil, "", err
	}
	// One connection: SQLite has a single writer anyway, and it keeps the
	// settings below in force for every query.
	db.SetMaxOpenConns(1)
	for _, q := range []string{
		"PRAGMA journal_mode = WAL",
		"PRAGMA busy_timeout = 5000",
		"PRAGMA foreign_keys = ON",
		schema,
	} {
		if _, err := db.Exec(q); err != nil {
			db.Close()
			return nil, "", fmt.Errorf("set up database: %w", err)
		}
	}
	if _, err := db.Exec(`INSERT OR IGNORE INTO meta (key, value) VALUES ('instance', ?)`, randomToken(9)); err != nil {
		db.Close()
		return nil, "", err
	}
	var instance string
	if err := db.QueryRow(`SELECT value FROM meta WHERE key = 'instance'`).Scan(&instance); err != nil {
		db.Close()
		return nil, "", err
	}
	return db, instance, nil
}

func randomToken(bytes int) string {
	b := make([]byte, bytes)
	if _, err := rand.Read(b); err != nil {
		panic(err) // the system's random source is broken
	}
	return base64.RawURLEncoding.EncodeToString(b)
}
