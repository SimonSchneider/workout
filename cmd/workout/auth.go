package main

// Sessions, and sign-in with any OpenID Connect provider, using only the standard library.
//
// The flow is the authorization-code flow with PKCE. After the code is
// exchanged, the user's identity is read from the provider's userinfo
// endpoint with the fresh access token, so no ID-token (JWT) handling is
// needed. A user is the pair (issuer, sub); there are no passwords here.
// passkeys.go has the other way to sign in.

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

const (
	sessionCookie = "workout_session"
	loginCookie   = "workout_login"
	sessionLife   = 365 * 24 * time.Hour
	loginLife     = 10 * time.Minute
)

type provider struct {
	Issuer   string `json:"issuer"`
	AuthURL  string `json:"authorization_endpoint"`
	TokenURL string `json:"token_endpoint"`
	UserURL  string `json:"userinfo_endpoint"`
}

type oidc struct {
	issuer, clientID, clientSecret, redirectURL string
	http                                        *http.Client

	mu       sync.Mutex
	provider *provider
}

// discover fetches the provider's endpoints once and remembers them. It is
// done on first use, so the server still starts while the provider is down.
func (o *oidc) discover(ctx context.Context) (*provider, error) {
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.provider != nil {
		return o.provider, nil
	}
	var p provider
	if err := o.getJSON(ctx, o.issuer+"/.well-known/openid-configuration", "", &p); err != nil {
		return nil, fmt.Errorf("oidc discovery: %w", err)
	}
	if strings.TrimRight(p.Issuer, "/") != o.issuer {
		return nil, fmt.Errorf("oidc discovery: provider calls itself %q, expected %q", p.Issuer, o.issuer)
	}
	if p.AuthURL == "" || p.TokenURL == "" || p.UserURL == "" {
		return nil, errors.New("oidc discovery: provider lists no authorization, token or userinfo endpoint")
	}
	o.provider = &p
	return &p, nil
}

func (o *oidc) getJSON(ctx context.Context, target, bearer string, out any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return err
	}
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	return o.do(req, out)
}

func (o *oidc) do(req *http.Request, out any) error {
	req.Header.Set("Accept", "application/json")
	res, err := o.http.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	body, err := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if err != nil {
		return err
	}
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("%s answered %s", req.URL.Host, res.Status)
	}
	return json.Unmarshal(body, out)
}

// identity trades an authorization code for the signed-in user's id and name.
func (o *oidc) identity(ctx context.Context, code, verifier string) (sub, name string, err error) {
	p, err := o.discover(ctx)
	if err != nil {
		return "", "", err
	}
	form := url.Values{
		"grant_type":    {"authorization_code"},
		"code":          {code},
		"redirect_uri":  {o.redirectURL},
		"code_verifier": {verifier},
	}
	if o.clientSecret == "" {
		form.Set("client_id", o.clientID) // public client: PKCE is the proof
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, p.TokenURL, strings.NewReader(form.Encode()))
	if err != nil {
		return "", "", err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	if o.clientSecret != "" {
		req.SetBasicAuth(url.QueryEscape(o.clientID), url.QueryEscape(o.clientSecret))
	}
	var token struct {
		AccessToken string `json:"access_token"`
	}
	if err := o.do(req, &token); err != nil {
		return "", "", fmt.Errorf("oidc token exchange: %w", err)
	}
	if token.AccessToken == "" {
		return "", "", errors.New("oidc token exchange: no access token in the answer")
	}

	var info struct {
		Sub      string `json:"sub"`
		Name     string `json:"name"`
		Username string `json:"preferred_username"`
		Email    string `json:"email"`
	}
	if err := o.getJSON(ctx, p.UserURL, token.AccessToken, &info); err != nil {
		return "", "", fmt.Errorf("oidc userinfo: %w", err)
	}
	if info.Sub == "" {
		return "", "", errors.New("oidc userinfo: no sub in the answer")
	}
	for _, n := range []string{info.Name, info.Username, info.Email} {
		if n != "" {
			return info.Sub, n, nil
		}
	}
	return info.Sub, "", nil
}

// ---- handlers ----------------------------------------------------------

func (a *app) cookie(name, value, path string, life time.Duration) *http.Cookie {
	c := &http.Cookie{
		Name:     name,
		Value:    value,
		Path:     path,
		HttpOnly: true,
		Secure:   strings.HasPrefix(a.baseURL, "https://"),
		SameSite: http.SameSiteLaxMode,
		MaxAge:   int(life.Seconds()),
	}
	if life <= 0 {
		c.MaxAge = -1 // delete
	}
	return c
}

// login sends the browser to the provider.
func (a *app) login(w http.ResponseWriter, r *http.Request) {
	p, err := a.oidc.discover(r.Context())
	if err != nil {
		a.authFailed(w, err)
		return
	}
	state, verifier := randomToken(16), randomToken(32)
	challenge := sha256.Sum256([]byte(verifier))
	http.SetCookie(w, a.cookie(loginCookie, state+"."+verifier, "/", loginLife))

	q := url.Values{
		"response_type":         {"code"},
		"client_id":             {a.oidc.clientID},
		"redirect_uri":          {a.oidc.redirectURL},
		"scope":                 {"openid profile"},
		"state":                 {state},
		"code_challenge":        {base64.RawURLEncoding.EncodeToString(challenge[:])},
		"code_challenge_method": {"S256"},
	}
	sep := "?"
	if strings.Contains(p.AuthURL, "?") {
		sep = "&"
	}
	http.Redirect(w, r, p.AuthURL+sep+q.Encode(), http.StatusFound)
}

// callback is where the provider sends the browser back to.
func (a *app) callback(w http.ResponseWriter, r *http.Request) {
	http.SetCookie(w, a.cookie(loginCookie, "", "/", 0))
	c, err := r.Cookie(loginCookie)
	if err != nil {
		a.authFailed(w, errors.New("callback without a login in progress"))
		return
	}
	state, verifier, _ := strings.Cut(c.Value, ".")
	q := r.URL.Query()
	if state == "" || subtle.ConstantTimeCompare([]byte(q.Get("state")), []byte(state)) != 1 {
		a.authFailed(w, errors.New("callback state does not match"))
		return
	}
	if e := q.Get("error"); e != "" {
		a.authFailed(w, fmt.Errorf("provider refused: %s %s", e, q.Get("error_description")))
		return
	}

	sub, name, err := a.oidc.identity(r.Context(), q.Get("code"), verifier)
	if err != nil {
		a.authFailed(w, err)
		return
	}
	token, err := a.signInAs(r.Context(), sub, name)
	if err != nil {
		a.authFailed(w, err)
		return
	}
	http.SetCookie(w, a.cookie(sessionCookie, token, "/", sessionLife))
	http.Redirect(w, r, a.baseURL+"/", http.StatusFound)
}

func (a *app) logout(w http.ResponseWriter, r *http.Request) {
	if c, err := r.Cookie(sessionCookie); err == nil {
		if _, err := a.db.ExecContext(r.Context(), `DELETE FROM sessions WHERE token_hash = ?`, hashToken(c.Value)); err != nil {
			log.Printf("logout: %v", err)
		}
	}
	http.SetCookie(w, a.cookie(sessionCookie, "", "/", 0))
	w.WriteHeader(http.StatusNoContent)
}

func (a *app) authFailed(w http.ResponseWriter, err error) {
	log.Printf("sign-in failed: %v", err)
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(http.StatusBadGateway)
	fmt.Fprintf(w, `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">`+
		`<title>Sign-in failed</title><body style="font: 18px system-ui; padding: 2rem">`+
		`<p>Sign-in did not work. Your workouts on this device are untouched.</p>`+
		`<p><a href="%s/">Back to the app</a></p>`, a.baseURL)
}

// ---- sessions ----------------------------------------------------------

// Only a hash of the session token is stored, so a copy of the database
// does not let anyone sign in.
func hashToken(token string) []byte {
	h := sha256.Sum256([]byte(token))
	return h[:]
}

// signInAs starts a session for a user of the provider.
func (a *app) signInAs(ctx context.Context, sub, name string) (string, error) {
	var userID int64
	err := a.db.QueryRowContext(ctx, `
		INSERT INTO users (issuer, sub, name) VALUES (?, ?, ?)
		ON CONFLICT (issuer, sub) DO UPDATE SET name = excluded.name
		RETURNING id`, a.oidc.issuer, sub, name).Scan(&userID)
	if err != nil {
		return "", err
	}
	return a.startSession(ctx, a.db, userID, nil)
}

// execer is the database or a transaction.
type execer interface {
	ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error)
}

// startSession returns the token of a new session. passkeyID is the passkey
// that it was started with, or nil.
func (a *app) startSession(ctx context.Context, db execer, userID int64, passkeyID any) (string, error) {
	now := a.now()
	if _, err := db.ExecContext(ctx, `DELETE FROM sessions WHERE expires_at <= ?`, now.Unix()); err != nil {
		return "", err
	}
	token := randomToken(32)
	_, err := db.ExecContext(ctx, `INSERT INTO sessions (token_hash, user_id, expires_at, passkey_id) VALUES (?, ?, ?, ?)`,
		hashToken(token), userID, now.Add(sessionLife).Unix(), passkeyID)
	return token, err
}

// user returns the signed-in user's id in this database and their account
// name for clients, or false.
func (a *app) user(r *http.Request) (id int64, account string, ok bool) {
	c, err := r.Cookie(sessionCookie)
	if err != nil {
		return 0, "", false
	}
	var issuer, sub string
	err = a.db.QueryRowContext(r.Context(), `
		SELECT users.id, users.issuer, users.sub
		FROM sessions JOIN users ON users.id = sessions.user_id
		WHERE token_hash = ? AND expires_at > ?`,
		hashToken(c.Value), a.now().Unix()).Scan(&id, &issuer, &sub)
	if err != nil {
		return 0, "", false
	}
	return id, accountName(issuer, sub), true
}

// accountName is the same for the same person in every database, unlike the
// user id. It is a hash so that the provider's own id stays on the server.
func accountName(issuer, sub string) string {
	h := sha256.Sum256([]byte(issuer + "\n" + sub))
	return base64.RawURLEncoding.EncodeToString(h[:16])
}
