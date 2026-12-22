package main

// The whole sync API is one call: POST /api/sync.
//
//	request   { scope, cursor, records }
//	response  { scope, account, cursor, records, more }
//
// The client sends the records it changed, and the cursor it got last time.
// The server keeps the newest version of each record (latest updatedAt wins,
// a delete wins a tie: the same rule as the client's store.merge) and answers
// with every record stored after that cursor, plus the new cursor.
//
// scope names this database and this user. A client whose scope differs
// (first sync, another account, or a server that was set up afresh) gets
// 409 with the right scope and account.
//
// account names the person, and stays the same when the server is set up
// afresh. If it is the account the client's records belong to (or they belong
// to nobody yet), the client starts over from cursor 0 with all of its
// records. If not, it keeps them to itself and switches to other records.

import (
	"encoding/json"
	"fmt"
	"log"
	"net/http"
)

const (
	maxBody  = 8 << 20 // bytes in one request
	pageSize = 1000    // records in one response
)

type syncRequest struct {
	Scope   string                       `json:"scope"`
	Cursor  int64                        `json:"cursor"`
	Records []map[string]json.RawMessage `json:"records"`
}

type syncResponse struct {
	Scope   string            `json:"scope"`
	Account string            `json:"account"`
	Cursor  int64             `json:"cursor"`
	Records []json.RawMessage `json:"records"`
	More    bool              `json:"more"`
}

const upsert = `
INSERT INTO records (user_id, id, updated_at, deleted, seq, data) VALUES (?, ?, ?, ?, ?, ?)
ON CONFLICT (user_id, id) DO UPDATE SET
	updated_at = excluded.updated_at,
	deleted    = excluded.deleted,
	seq        = excluded.seq,
	data       = excluded.data
WHERE excluded.updated_at > records.updated_at
   OR (excluded.updated_at = records.updated_at AND excluded.deleted AND NOT records.deleted)`

func (a *app) sync(w http.ResponseWriter, r *http.Request) {
	userID, account, ok := a.user(r)
	if !ok {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "signed out"})
		return
	}
	var req syncRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxBody)).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "bad request"})
		return
	}
	scope := fmt.Sprintf("%s.%d", a.instance, userID)
	if req.Scope != scope {
		writeJSON(w, http.StatusConflict, map[string]string{"scope": scope, "account": account})
		return
	}

	res, err := a.exchange(r, userID, req)
	if err != nil {
		log.Printf("sync: %v", err)
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "server error"})
		return
	}
	res.Scope, res.Account = scope, account
	writeJSON(w, http.StatusOK, res)
}

// exchange stores what the client sent and collects what it has not seen,
// in one transaction.
func (a *app) exchange(r *http.Request, userID int64, req syncRequest) (*syncResponse, error) {
	ctx := r.Context()
	tx, err := a.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	var seq int64
	if err := tx.QueryRowContext(ctx, `SELECT COALESCE(MAX(seq), 0) FROM records WHERE user_id = ?`, userID).Scan(&seq); err != nil {
		return nil, err
	}
	for _, fields := range req.Records {
		rec, ok := parseRecord(fields)
		if !ok {
			continue // the client's merge skips these too
		}
		seq++
		if _, err := tx.ExecContext(ctx, upsert, userID, rec.id, rec.updatedAt, rec.deleted, seq, rec.data); err != nil {
			return nil, err
		}
	}

	rows, err := tx.QueryContext(ctx,
		`SELECT seq, data FROM records WHERE user_id = ? AND seq > ? ORDER BY seq LIMIT ?`,
		userID, req.Cursor, pageSize+1)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	res := &syncResponse{Cursor: req.Cursor, Records: []json.RawMessage{}}
	for rows.Next() {
		if len(res.Records) == pageSize {
			res.More = true
			break
		}
		var data string
		if err := rows.Scan(&res.Cursor, &data); err != nil {
			return nil, err
		}
		res.Records = append(res.Records, json.RawMessage(data))
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	rows.Close()
	return res, tx.Commit()
}

type record struct {
	id        string
	updatedAt float64
	deleted   bool
	data      string
}

// parseRecord picks out what the server needs to know about a record. The
// rest of the record is stored and returned as it came, apart from "dirty",
// which only means something on the device that set it.
func parseRecord(fields map[string]json.RawMessage) (record, bool) {
	var rec record
	var kind string
	if json.Unmarshal(fields["id"], &rec.id) != nil || rec.id == "" {
		return rec, false
	}
	if json.Unmarshal(fields["type"], &kind) != nil || kind == "" {
		return rec, false
	}
	_ = json.Unmarshal(fields["updatedAt"], &rec.updatedAt) // missing counts as oldest
	_ = json.Unmarshal(fields["deleted"], &rec.deleted)
	delete(fields, "dirty")
	data, err := json.Marshal(fields)
	if err != nil {
		return rec, false
	}
	rec.data = string(data)
	return rec, true
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(v); err != nil {
		log.Printf("write response: %v", err)
	}
}
