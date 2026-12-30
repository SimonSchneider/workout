package main

import (
	"crypto/rand"
	"database/sql"
	"encoding/base64"
	"fmt"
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
-- A user who only has passkeys has the issuer "passkey" and a random sub.
CREATE TABLE IF NOT EXISTS passkeys (
	id         TEXT PRIMARY KEY, -- chosen by the device, as base64url
	user_id    INTEGER NOT NULL REFERENCES users(id),
	public_key BLOB NOT NULL,
	name       TEXT NOT NULL,    -- the device it was made on
	created_at INTEGER NOT NULL,
	used_at    INTEGER NOT NULL
);
-- What devices were asked to sign, until they answer. For a new passkey it also
-- says what gives them the right to one.
CREATE TABLE IF NOT EXISTS challenges (
	hash       BLOB PRIMARY KEY,
	purpose    TEXT NOT NULL,
	link_hash  BLOB,             -- of the link they came with
	user_id    INTEGER,          -- who the passkey is for, if they exist
	sub        TEXT NOT NULL,    -- of a new user
	name       TEXT NOT NULL,    -- of a new user
	expires_at INTEGER NOT NULL
);
-- What lets a program download a person's records, see export.go.
CREATE TABLE IF NOT EXISTS backup_tokens (
	hash       BLOB PRIMARY KEY,
	id         TEXT NOT NULL UNIQUE, -- to name it by, as the token itself is secret
	user_id    INTEGER NOT NULL REFERENCES users(id),
	created_at INTEGER NOT NULL,
	used_at    INTEGER NOT NULL      -- 0 if it never was
);
-- Links that add a passkey to an account, or invite someone to a new one.
CREATE TABLE IF NOT EXISTS links (
	hash       BLOB PRIMARY KEY,
	user_id    INTEGER,          -- NULL for an invitation
	expires_at INTEGER NOT NULL
);
`

// openDB opens (and if needed creates) the database. It returns the
// database's instance id: a random value made once per database file, so a
// client can tell when it is talking to a different or recreated server.
func openDB(path string) (*sql.DB, string, error) {
	db, err := connect(path)
	if err != nil {
		return nil, "", err
	}
	// One connection: SQLite has a single writer anyway, and it keeps the
	// settings in force for every query.
	db.SetMaxOpenConns(1)
	if err := prepare(db); err != nil {
		db.Close()
		return nil, "", fmt.Errorf("set up database: %w", err)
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

func prepare(db *sql.DB) error {
	for _, q := range append(settings, schema) {
		if _, err := db.Exec(q); err != nil {
			return err
		}
	}
	// Databases from before there were passkeys lack this column. Removing a
	// passkey ends the sessions that it started.
	var has bool
	if err := db.QueryRow(`SELECT COUNT(*) > 0 FROM pragma_table_info('sessions') WHERE name = 'passkey_id'`).Scan(&has); err != nil || has {
		return err
	}
	_, err := db.Exec(`ALTER TABLE sessions ADD COLUMN passkey_id TEXT`)
	return err
}

func randomToken(bytes int) string {
	b := make([]byte, bytes)
	if _, err := rand.Read(b); err != nil {
		panic(err) // the system's random source is broken
	}
	return base64.RawURLEncoding.EncodeToString(b)
}
