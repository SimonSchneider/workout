package main

// Automatic backups: GET /api/backup answers with everything one person has,
// as the same JSON file that "Export backup" makes, so "Import backup" reads
// it. It takes a token that the person makes on the account page. The token
// does nothing else, and they can remove it.

import (
	"bufio"
	"context"
	"database/sql"
	"errors"
	"log"
	"net/http"
	"strings"
)

func (a *app) backupRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/backup", a.export)
	mux.HandleFunc("POST /auth/backup-tokens", answer(a.makeBackupToken))
	mux.HandleFunc("DELETE /auth/backup-tokens/{id}", answer(a.removeBackupToken))
}

// export writes the records as they are stored, deleted ones included.
func (a *app) export(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	scheme, token, _ := strings.Cut(r.Header.Get("Authorization"), " ")
	err := sql.ErrNoRows
	var userID int64
	if strings.EqualFold(scheme, "Bearer") {
		err = a.db.QueryRowContext(ctx, `UPDATE backup_tokens SET used_at = ? WHERE hash = ? RETURNING user_id`,
			a.now().Unix(), hashToken(strings.TrimSpace(token))).Scan(&userID)
	}
	if errors.Is(err, sql.ErrNoRows) {
		w.Header().Set("WWW-Authenticate", "Bearer")
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "unknown backup token"})
		return
	}
	var rows *sql.Rows
	if err == nil {
		rows, err = a.db.QueryContext(ctx, `SELECT data FROM records WHERE user_id = ? ORDER BY seq`, userID)
	}
	if err != nil {
		log.Printf("backup: %v", err)
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "server error"})
		return
	}
	defer rows.Close()

	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	out := bufio.NewWriter(w)
	out.WriteString(`{"app":"workout","version":1,"records":[`)
	sep := ""
	for rows.Next() {
		var data string
		if err = rows.Scan(&data); err != nil {
			break
		}
		out.WriteString(sep)
		out.WriteString(data)
		sep = ",\n"
	}
	if err := errors.Join(err, rows.Err()); err != nil {
		// Without its end the file isn't valid JSON, so nobody takes it for complete.
		log.Printf("backup: %v", err)
	} else {
		out.WriteString("]}\n")
	}
	out.Flush()
}

type backupToken struct {
	ID        string `json:"id"`
	CreatedAt int64  `json:"createdAt"` // in seconds
	UsedAt    int64  `json:"usedAt"`    // 0 if it never was
}

func (a *app) listBackupTokens(ctx context.Context, userID int64) ([]backupToken, error) {
	rows, err := a.db.QueryContext(ctx, `SELECT id, created_at, used_at FROM backup_tokens WHERE user_id = ? ORDER BY created_at, id`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []backupToken{}
	for rows.Next() {
		var t backupToken
		if err := rows.Scan(&t.ID, &t.CreatedAt, &t.UsedAt); err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

// makeBackupToken is the only time that the token can be seen.
func (a *app) makeBackupToken(r *http.Request, _ http.ResponseWriter) (any, error) {
	userID, _, ok := a.user(r)
	if !ok {
		return nil, errSignedOut
	}
	token := randomToken(32)
	_, err := a.db.ExecContext(r.Context(), `INSERT INTO backup_tokens (hash, id, user_id, created_at, used_at) VALUES (?, ?, ?, ?, 0)`,
		hashToken(token), randomToken(9), userID, a.now().Unix())
	return object{"token": token, "address": a.baseURL + "/api/backup"}, err
}

func (a *app) removeBackupToken(r *http.Request, _ http.ResponseWriter) (any, error) {
	userID, _, ok := a.user(r)
	if !ok {
		return nil, errSignedOut
	}
	_, err := a.db.ExecContext(r.Context(), `DELETE FROM backup_tokens WHERE id = ? AND user_id = ?`, r.PathValue("id"), userID)
	return object{}, err
}
