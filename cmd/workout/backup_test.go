//go:build !js

package main

import (
	"os"
	"path/filepath"
	"testing"
)

// recordIDs opens a database file the way the server does and lists what is
// in it.
func recordIDs(t *testing.T, path string) (ids map[string]bool, instance string) {
	t.Helper()
	db, instance, err := openDB(path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	rows, err := db.Query(`SELECT id FROM records`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	ids = map[string]bool{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			t.Fatal(err)
		}
		ids[id] = true
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return ids, instance
}

func TestBackupOfRunningServerHasRecentWrites(t *testing.T) {
	e := newEnv(t)
	alice := e.signIn("alice")
	scope := e.scope(alice)
	e.call(alice, scope, 0, set("recent", 1, 80))

	// Why the command exists: the database file alone lacks the write, which
	// is still in the write-ahead log.
	file, err := os.ReadFile(e.dbPath)
	if err != nil {
		t.Fatal(err)
	}
	plain := filepath.Join(t.TempDir(), "plain.db")
	if err := os.WriteFile(plain, file, 0o600); err != nil {
		t.Fatal(err)
	}
	if ids, _ := recordIDs(t, plain); ids["recent"] {
		t.Error("a plain copy has the recent write, so this test proves nothing")
	}

	dest := filepath.Join(t.TempDir(), "my backup.db")
	if err := backupDB(e.dbPath, dest); err != nil {
		t.Fatal(err)
	}

	// The server carries on, and a second backup replaces the first.
	if status, _ := e.call(alice, scope, 0, set("later", 2, 85)); status != 200 {
		t.Fatalf("sync after a backup: %d", status)
	}
	second := filepath.Join(t.TempDir(), "second.db")
	for range 2 {
		if err := backupDB(e.dbPath, second); err != nil {
			t.Fatal(err)
		}
	}

	ids, instance := recordIDs(t, dest)
	if !ids["recent"] || ids["later"] {
		t.Errorf("first backup holds %v, want only the write made before it", ids)
	}
	if ids, _ := recordIDs(t, second); !ids["recent"] || !ids["later"] {
		t.Errorf("second backup holds %v, want both writes", ids)
	}
	// Devices must not mistake a restored backup for the server they last
	// synced with, or they would not resend what the backup lacks.
	if _, original := recordIDs(t, e.dbPath); instance == original {
		t.Error("the backup kept the instance id")
	}
}

func TestFailedBackupLeavesFilesAlone(t *testing.T) {
	e := newEnv(t)
	dir := t.TempDir()

	if err := backupDB(filepath.Join(dir, "missing.db"), filepath.Join(dir, "out.db")); err == nil {
		t.Error("backed up a database that does not exist")
	}
	link := filepath.Join(dir, "link.db")
	if err := os.Symlink(e.dbPath, link); err != nil {
		t.Fatal(err)
	}
	for _, dest := range []string{e.dbPath, e.dbPath + "-wal", e.dbPath + "-shm", link} {
		if err := backupDB(e.dbPath, dest); err == nil {
			t.Errorf("wrote a backup over %s", dest)
		}
	}

	broken := filepath.Join(dir, "broken.db")
	earlier := filepath.Join(dir, "earlier.db")
	os.WriteFile(broken, []byte("this is not a database, just some text"), 0o600)
	os.WriteFile(earlier, []byte("an earlier backup"), 0o600)
	if err := backupDB(broken, earlier); err == nil {
		t.Error("backed up a broken database")
	}
	if got, _ := os.ReadFile(earlier); string(got) != "an earlier backup" {
		t.Error("a failed backup replaced the earlier one")
	}

	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 3 { // link, broken and earlier
		t.Errorf("failed backups left files behind: %v", entries)
	}
}
