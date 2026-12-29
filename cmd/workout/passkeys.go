package main

// Sign-in with passkeys, for servers without a provider or next to one. The
// checks are in internal/passkey; this decides who may have one.
//
// A new passkey takes something that entitles a person to it: the setup code
// while there are no users, a link, or being signed in. Links and challenges
// work once and only for a while, and are used up in the same transaction
// that they take effect in.

import (
	"context"
	"crypto/subtle"
	"database/sql"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/SimonSchneider/workout/internal/passkey"
)

const (
	passkeyIssuer = "passkey" // real issuers are addresses
	minSetupCode  = 16

	challengeLife = 5 * time.Minute
	deviceLife    = 10 * time.Minute // for someone with both devices at hand
	inviteLife    = 7 * 24 * time.Hour
	recoverLife   = 24 * time.Hour
)

// What a challenge is for.
const (
	forSignIn  = "signin"
	forSetup   = "setup"  // the first account
	forInvited = "invite" // a new account, by a link
	forDevice  = "device" // another passkey, by a link
	forMyself  = "myself" // another passkey, for whoever is signed in
)

//go:embed auth.html
var authHTML []byte

//go:embed auth.js
var authJS []byte

func authPage(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Content-Security-Policy", "frame-ancestors 'none'")
	w.Write(authHTML)
}

func authScript(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	w.Write(authJS)
}

func (a *app) passkeyRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /auth/link", authPage) // the token is in the fragment, which browsers keep to themselves
	mux.HandleFunc("GET /auth/options", answer(a.options))
	mux.HandleFunc("POST /auth/signin/challenge", answer(a.signInChallenge))
	mux.HandleFunc("POST /auth/signin", answer(a.signIn))
	mux.HandleFunc("POST /auth/passkeys/challenge", answer(a.newChallenge))
	mux.HandleFunc("POST /auth/passkeys", answer(a.addPasskey))
	mux.HandleFunc("DELETE /auth/passkeys/{id}", answer(a.removePasskey))
	mux.HandleFunc("POST /auth/links", answer(a.makeLink))
	mux.HandleFunc("POST /auth/links/check", answer(a.checkLink))
}

// ---- handlers ----------------------------------------------------------

type object = map[string]any

// options tells the sign-in page what there is to offer.
func (a *app) options(r *http.Request, _ http.ResponseWriter) (any, error) {
	setup := false
	if a.setupCode != "" {
		if err := a.db.QueryRowContext(r.Context(), `SELECT NOT EXISTS (SELECT 1 FROM users)`).Scan(&setup); err != nil {
			return nil, err
		}
	}
	return object{"provider": a.oidc != nil, "setup": setup}, nil
}

func (a *app) signInChallenge(r *http.Request, _ http.ResponseWriter) (any, error) {
	text, err := a.saveChallenge(r.Context(), challenge{purpose: forSignIn})
	return object{"challenge": text, "site": a.passkeys.ID}, err
}

func (a *app) signIn(r *http.Request, w http.ResponseWriter) (any, error) {
	var used passkey.Used
	if err := readJSON(w, r, &used); err != nil {
		return nil, err
	}
	ctx, text := r.Context(), passkey.Challenge(used.ClientData)
	c, err := a.takeChallenge(ctx, a.db, text)
	if err != nil {
		return nil, err
	}
	if c.purpose != forSignIn {
		return nil, errTooLate
	}
	var key []byte
	var userID int64
	var issuer, sub string
	err = a.db.QueryRowContext(ctx, `
		SELECT passkeys.public_key, users.id, users.issuer, users.sub
		FROM passkeys JOIN users ON users.id = passkeys.user_id
		WHERE passkeys.id = ?`, used.ID.String()).Scan(&key, &userID, &issuer, &sub)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, refusal("This passkey isn’t known here. If you removed it from your account, delete it from this device too.")
	}
	if err != nil {
		return nil, err
	}
	if err := a.passkeys.Use(text, key, used); err != nil {
		return nil, err
	}
	if len(used.User) > 0 && string(used.User) != accountName(issuer, sub) {
		return nil, passkey.ErrInvalid
	}
	var token string
	err = a.tx(ctx, func(tx *sql.Tx) error {
		// The passkey may have been removed just now.
		if err := expectRow(tx.ExecContext(ctx, `UPDATE passkeys SET used_at = ? WHERE id = ?`, a.now().Unix(), used.ID.String())); err != nil {
			return err
		}
		token, err = a.startSession(ctx, tx, userID, used.ID.String())
		return err
	})
	if err != nil {
		return nil, err
	}
	http.SetCookie(w, a.cookie(sessionCookie, token, "/", sessionLife))
	return object{}, nil
}

// newChallenge starts creating a passkey. One of the fields says what entitles
// them to it; without any it is for whoever is signed in.
func (a *app) newChallenge(r *http.Request, w http.ResponseWriter) (any, error) {
	var req struct{ Name, Setup, Link string }
	if err := readJSON(w, r, &req); err != nil {
		return nil, err
	}
	ctx := r.Context()
	var c challenge
	switch {
	case req.Setup != "":
		if a.setupCode == "" || subtle.ConstantTimeCompare([]byte(strings.TrimSpace(req.Setup)), []byte(a.setupCode)) != 1 {
			return nil, refusal("That isn’t the setup code.")
		}
		c.purpose = forSetup
	case req.Link != "":
		c.linkHash = hashToken(req.Link)
		user, err := a.link(ctx, a.db, c.linkHash)
		if err != nil {
			return nil, err
		}
		c.userID, c.purpose = user, forInvited
		if user.Valid {
			c.purpose = forDevice
		}
	default:
		id, _, ok := a.user(r)
		if !ok {
			return nil, errSignedOut
		}
		c.purpose, c.userID = forMyself, sql.NullInt64{Int64: id, Valid: true}
	}

	known := []string{}
	var account string
	if c.userID.Valid {
		var issuer, sub string
		if err := a.db.QueryRowContext(ctx, `SELECT issuer, sub, name FROM users WHERE id = ?`, c.userID.Int64).Scan(&issuer, &sub, &c.name); err != nil {
			return nil, err
		}
		account = accountName(issuer, sub)
		passkeys, err := a.listPasskeys(ctx, c.userID.Int64)
		if err != nil {
			return nil, err
		}
		for _, p := range passkeys {
			known = append(known, p.ID)
		}
	} else {
		c.name = strings.TrimSpace(req.Name)
		if n := utf8.RuneCountInString(c.name); n == 0 || n > 100 {
			return nil, refusal("Enter your name.")
		}
		c.sub = randomToken(16)
		account = accountName(passkeyIssuer, c.sub)
	}
	text, err := a.saveChallenge(ctx, c)
	return object{
		"challenge": text, "site": a.passkeys.ID, "known": known,
		"user": object{"id": account, "name": c.name},
	}, err
}

func (a *app) addPasskey(r *http.Request, w http.ResponseWriter) (any, error) {
	var req struct {
		passkey.Created
		Name string `json:"name"` // of the device
	}
	if err := readJSON(w, r, &req); err != nil {
		return nil, err
	}
	text := passkey.Challenge(req.ClientData)
	if err := a.passkeys.Create(text, req.Created); err != nil {
		return nil, err
	}
	signedIn, _, isSignedIn := a.user(r)
	device := []rune(strings.TrimSpace(req.Name))
	if len(device) == 0 {
		device = []rune("Passkey")
	}
	device = device[:min(len(device), 50)]

	ctx, now := r.Context(), a.now().Unix()
	var token string
	err := a.tx(ctx, func(tx *sql.Tx) error {
		c, err := a.takeChallenge(ctx, tx, text)
		if err != nil {
			return err
		}
		switch c.purpose {
		case forMyself:
			if !isSignedIn || signedIn != c.userID.Int64 {
				return errSignedOut
			}
		case forDevice, forInvited:
			if err := expectRow(tx.ExecContext(ctx, `DELETE FROM links WHERE hash = ? AND expires_at > ?`, c.linkHash, now)); err != nil {
				return err
			}
		case forSetup:
			var users bool
			if err := tx.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM users)`).Scan(&users); err != nil {
				return err
			}
			if users {
				return refusal("The first account exists already.")
			}
		default:
			return errTooLate
		}
		if !c.userID.Valid {
			if err := tx.QueryRowContext(ctx, `INSERT INTO users (issuer, sub, name) VALUES (?, ?, ?) RETURNING id`,
				passkeyIssuer, c.sub, c.name).Scan(&c.userID); err != nil {
				return err
			}
		}
		if err := expectRow(tx.ExecContext(ctx, `
			INSERT INTO passkeys (id, user_id, public_key, name, created_at, used_at) VALUES (?, ?, ?, ?, ?, ?)
			ON CONFLICT DO NOTHING`, req.ID.String(), c.userID.Int64, []byte(req.PublicKey), string(device), now, now)); err != nil {
			return err
		}
		if c.purpose != forMyself {
			token, err = a.startSession(ctx, tx, c.userID.Int64, req.ID.String())
		}
		return err
	})
	if err != nil {
		return nil, err
	}
	if token != "" {
		http.SetCookie(w, a.cookie(sessionCookie, token, "/", sessionLife))
	}
	return object{}, nil
}

type passkeyInfo struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	CreatedAt int64  `json:"createdAt"` // in seconds
	UsedAt    int64  `json:"usedAt"`
}

// account is what the account page shows.
func (a *app) account(r *http.Request, _ http.ResponseWriter) (any, error) {
	id, _, ok := a.user(r)
	if !ok {
		return nil, errSignedOut
	}
	var name string
	if err := a.db.QueryRowContext(r.Context(), `SELECT name FROM users WHERE id = ?`, id).Scan(&name); err != nil {
		return nil, err
	}
	owner, err := a.isOwner(r.Context(), id)
	if err != nil {
		return nil, err
	}
	passkeys, err := a.listPasskeys(r.Context(), id)
	return object{"name": name, "canUsePasskeys": a.passkeys != nil, "canInvite": a.passkeys != nil && owner, "passkeys": passkeys}, err
}

func (a *app) removePasskey(r *http.Request, _ http.ResponseWriter) (any, error) {
	userID, _, ok := a.user(r)
	if !ok {
		return nil, errSignedOut
	}
	ctx, id := r.Context(), r.PathValue("id")
	return object{}, a.tx(ctx, func(tx *sql.Tx) error {
		if err := expectRow(tx.ExecContext(ctx, `DELETE FROM passkeys WHERE id = ? AND user_id = ?`, id, userID)); err != nil {
			return err
		}
		var issuer string
		var left int
		if err := tx.QueryRowContext(ctx, `SELECT issuer, (SELECT COUNT(*) FROM passkeys WHERE user_id = users.id) FROM users WHERE id = ?`, userID).Scan(&issuer, &left); err != nil {
			return err
		}
		if left == 0 && (a.oidc == nil || a.oidc.issuer != issuer) {
			return refusal("This is your only way to sign in. Add another passkey first.")
		}
		// Signs out the devices that used it, and stops whatever such a device
		// may have started to get in again another way.
		if _, err := tx.ExecContext(ctx, `DELETE FROM sessions WHERE passkey_id = ?`, id); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `DELETE FROM links WHERE user_id = ?`, userID); err != nil {
			return err
		}
		_, err := tx.ExecContext(ctx, `DELETE FROM challenges WHERE user_id = ?`, userID)
		return err
	})
}

// makeLink returns a link for another device of the same person, or an
// invitation for someone else. Only the first user can invite.
func (a *app) makeLink(r *http.Request, w http.ResponseWriter) (any, error) {
	id, _, ok := a.user(r)
	if !ok {
		return nil, errSignedOut
	}
	var req struct{ Invite bool }
	if err := readJSON(w, r, &req); err != nil {
		return nil, err
	}
	user, life := sql.NullInt64{Int64: id, Valid: true}, deviceLife
	if req.Invite {
		if owner, err := a.isOwner(r.Context(), id); err != nil {
			return nil, err
		} else if !owner {
			return nil, refusal("Only the first account can invite people.")
		}
		user, life = sql.NullInt64{}, inviteLife
	}
	link, err := a.saveLink(r.Context(), user, life)
	return object{"link": link}, err
}

// checkLink says whose account a link is for: "" if it is an invitation.
func (a *app) checkLink(r *http.Request, w http.ResponseWriter) (any, error) {
	var req struct{ Link string }
	if err := readJSON(w, r, &req); err != nil {
		return nil, err
	}
	user, err := a.link(r.Context(), a.db, hashToken(req.Link))
	if err != nil {
		return nil, err
	}
	var name string
	if user.Valid {
		err = a.db.QueryRowContext(r.Context(), `SELECT name FROM users WHERE id = ?`, user.Int64).Scan(&name)
	}
	return object{"invitation": !user.Valid, "name": name}, err
}

// recover makes a link for someone who lost their passkeys, given their name.
// It returns what to tell whoever asked.
func (a *app) recover(ctx context.Context, name string) (string, error) {
	if a.passkeys == nil {
		return "", errors.New("this only helps with passkeys, and WORKOUT_PASSKEYS isn't on")
	}
	var id int64
	var count int
	if err := a.db.QueryRowContext(ctx, `SELECT COALESCE(MIN(id), 0), COUNT(*) FROM users WHERE name = ? COLLATE NOCASE`, name).Scan(&id, &count); err != nil {
		return "", err
	}
	if count != 1 {
		return "", fmt.Errorf("%d people are called %q", count, name)
	}
	link, err := a.saveLink(ctx, sql.NullInt64{Int64: id, Valid: true}, recoverLife)
	return fmt.Sprintf("This link lets whoever opens it into the account of %s, once, for 24 hours:\n\n  %s\n", name, link), err
}

// ---- storage -----------------------------------------------------------

type challenge struct {
	purpose   string
	linkHash  []byte
	userID    sql.NullInt64 // who the passkey is for, if they exist
	sub, name string        // of a new user
}

// saveChallenge returns the text to sign. Browsers take its bytes and report
// them as base64url, which is what it looks like already.
func (a *app) saveChallenge(ctx context.Context, c challenge) (string, error) {
	now, text := a.now(), randomToken(32)
	if _, err := a.db.ExecContext(ctx, `DELETE FROM challenges WHERE expires_at <= ?`, now.Unix()); err != nil {
		return "", err
	}
	_, err := a.db.ExecContext(ctx, `INSERT INTO challenges (hash, purpose, link_hash, user_id, sub, name, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		hashToken(text), c.purpose, c.linkHash, c.userID, c.sub, c.name, now.Add(challengeLife).Unix())
	return text, err
}

// queryer is the database or a transaction.
type queryer interface {
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
}

// takeChallenge uses a challenge up.
func (a *app) takeChallenge(ctx context.Context, db queryer, text string) (challenge, error) {
	var c challenge
	err := db.QueryRowContext(ctx, `DELETE FROM challenges WHERE hash = ? AND expires_at > ? RETURNING purpose, link_hash, user_id, sub, name`,
		hashToken(text), a.now().Unix()).Scan(&c.purpose, &c.linkHash, &c.userID, &c.sub, &c.name)
	if errors.Is(err, sql.ErrNoRows) {
		return c, errTooLate
	}
	return c, err
}

// saveLink returns the address of a new link. Without a user it is an invitation.
func (a *app) saveLink(ctx context.Context, user sql.NullInt64, life time.Duration) (string, error) {
	now, token := a.now(), randomToken(32)
	if _, err := a.db.ExecContext(ctx, `DELETE FROM links WHERE expires_at <= ?`, now.Unix()); err != nil {
		return "", err
	}
	_, err := a.db.ExecContext(ctx, `INSERT INTO links (hash, user_id, expires_at) VALUES (?, ?, ?)`, hashToken(token), user, now.Add(life).Unix())
	return a.baseURL + "/auth/link#" + token, err
}

// link returns the user that a link is for, if it isn't an invitation.
func (a *app) link(ctx context.Context, db queryer, hash []byte) (user sql.NullInt64, err error) {
	err = db.QueryRowContext(ctx, `SELECT user_id FROM links WHERE hash = ? AND expires_at > ?`, hash, a.now().Unix()).Scan(&user)
	if errors.Is(err, sql.ErrNoRows) {
		return user, errTooLate
	}
	return user, err
}

func (a *app) isOwner(ctx context.Context, userID int64) (owner bool, err error) {
	err = a.db.QueryRowContext(ctx, `SELECT MIN(id) = ? FROM users`, userID).Scan(&owner)
	return owner, err
}

func (a *app) listPasskeys(ctx context.Context, userID int64) ([]passkeyInfo, error) {
	rows, err := a.db.QueryContext(ctx, `SELECT id, name, created_at, used_at FROM passkeys WHERE user_id = ? ORDER BY created_at, id`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []passkeyInfo{}
	for rows.Next() {
		var p passkeyInfo
		if err := rows.Scan(&p.ID, &p.Name, &p.CreatedAt, &p.UsedAt); err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

func (a *app) tx(ctx context.Context, do func(*sql.Tx) error) error {
	tx, err := a.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := do(tx); err != nil {
		return err
	}
	return tx.Commit()
}

func expectRow(res sql.Result, err error) error {
	if err != nil {
		return err
	}
	if n, err := res.RowsAffected(); err != nil || n > 0 {
		return err
	}
	return errTooLate
}

// ---- answers -----------------------------------------------------------

// refusal is an error whose text is for the user.
type refusal string

func (r refusal) Error() string { return string(r) }

const errTooLate = refusal("This took too long, or was already used. Try again, or ask for a new link.")

var (
	errSignedOut  = errors.New("signed out")
	errBadRequest = errors.New("bad request")
)

func readJSON(w http.ResponseWriter, r *http.Request, into any) error {
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(into); err != nil {
		return errBadRequest
	}
	return nil
}

// answer writes what a handler returns as JSON.
func answer(handle func(*http.Request, http.ResponseWriter) (any, error)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		out, err := handle(r, w)
		status, text := http.StatusOK, ""
		var told refusal
		switch {
		case err == nil:
			writeJSON(w, status, out)
			return
		case errors.As(err, &told):
			status, text = http.StatusUnprocessableEntity, string(told)
		case errors.Is(err, errSignedOut):
			status, text = http.StatusUnauthorized, "You’re signed out."
		case errors.Is(err, errBadRequest):
			status, text = http.StatusBadRequest, "bad request"
		case errors.Is(err, passkey.ErrInvalid):
			log.Printf("passkey refused: %v", err)
			status, text = http.StatusUnprocessableEntity, "That passkey couldn’t be checked. Try again."
		default:
			log.Printf("%s: %v", r.URL.Path, err)
			status, text = http.StatusInternalServerError, "Something went wrong on the server. Try again later."
		}
		writeJSON(w, status, map[string]string{"error": text})
	}
}
