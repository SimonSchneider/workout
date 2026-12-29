//go:build !js

package main

import (
	"database/sql"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
)

// backupDB writes a snapshot of the database at dbPath to the file dest. It
// is safe while a server is using the database: recent writes that are still
// in the write-ahead log are included, and the server carries on meanwhile.
//
// dest is replaced only once the snapshot is complete, so a failed backup
// leaves an earlier one as it was.
//
// The snapshot leaves out the instance id. A server started on it makes a new
// one, so every device starts its sync over and sends the server whatever it
// logged after the backup was taken. With the old id, devices would take
// those records for already synced.
func backupDB(dbPath, dest string) error {
	source, err := os.Stat(dbPath) // opening a missing file would create it
	if err != nil {
		return err
	}
	for _, suffix := range []string{"", "-wal", "-shm"} {
		if filepath.Clean(dest) == filepath.Clean(dbPath)+suffix {
			return fmt.Errorf("%s belongs to the database itself", dest)
		}
	}
	if old, err := os.Stat(dest); err == nil {
		if os.SameFile(source, old) {
			return fmt.Errorf("%s is the database itself", dest)
		}
		if !old.Mode().IsRegular() {
			return fmt.Errorf("%s is not a regular file", dest)
		}
	} else if !errors.Is(err, fs.ErrNotExist) {
		return err
	}

	// Next to dest, so that it can be renamed into place. Readable by its
	// owner only: it holds everyone's data.
	tmp, err := os.CreateTemp(filepath.Dir(dest), ".workout-backup-*")
	if err != nil {
		return err
	}
	tmp.Close()
	defer os.Remove(tmp.Name()) // does nothing after the rename

	if err := execAll(dbPath,
		statement{"PRAGMA busy_timeout = 5000", nil},
		statement{"VACUUM INTO ?", []any{tmp.Name()}},
	); err != nil {
		return fmt.Errorf("copy database: %w", err)
	}
	if err := execAll(tmp.Name(),
		statement{"DELETE FROM meta WHERE key = 'instance'", nil},
	); err != nil {
		return fmt.Errorf("finish backup: %w", err)
	}
	return os.Rename(tmp.Name(), dest)
}

type statement struct {
	sql  string
	args []any
}

// execAll opens a database file as it is, runs the statements on one
// connection and closes it.
func execAll(path string, statements ...statement) error {
	db, err := sql.Open("sqlite", path)
	if err != nil {
		return err
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	for _, s := range statements {
		if _, err := db.Exec(s.sql, s.args...); err != nil {
			return err
		}
	}
	return db.Close()
}
