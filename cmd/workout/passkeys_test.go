//go:build !js

package main

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"testing"
	"time"

	workout "github.com/SimonSchneider/workout"
	"github.com/SimonSchneider/workout/internal/passkey"
	"github.com/SimonSchneider/workout/internal/passkeytest"
)

type passkeyServer struct {
	t    *testing.T
	app  *app
	url  string
	site passkey.Site
	sync *harness // for its sync helpers
}

func newPasskeyServer(t *testing.T) *passkeyServer {
	db, instance, err := openDB(filepath.Join(t.TempDir(), "w.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	var handler http.Handler
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { handler.ServeHTTP(w, r) }))
	t.Cleanup(server.Close)
	address := strings.Replace(server.URL, "127.0.0.1", "localhost", 1)
	public, _ := url.Parse(address)
	site, err := passkey.NewSite(public)
	if err != nil {
		t.Fatal(err)
	}
	a := newApp(config{baseURL: address, passkeys: &site}, db, instance)
	handler = a.handler(workout.Web)
	return &passkeyServer{t, a, address, site, &harness{t: t, url: address}}
}

// person is someone with one device and the passkey on it.
type person struct {
	*http.Client
	s      *passkeyServer
	device *passkeytest.Device
}

func (s *passkeyServer) person() *person {
	jar, _ := cookiejar.New(nil)
	return &person{&http.Client{Jar: jar}, s, passkeytest.New(s.site)}
}

func (p *person) call(method, path string, body, out any) int {
	p.s.t.Helper()
	data, _ := json.Marshal(body)
	req, _ := http.NewRequest(method, p.s.url+path, bytes.NewReader(data))
	res, err := p.Do(req)
	if err != nil {
		p.s.t.Fatal(err)
	}
	defer res.Body.Close()
	if out != nil && res.StatusCode == http.StatusOK {
		if err := json.NewDecoder(res.Body).Decode(out); err != nil {
			p.s.t.Fatal(err)
		}
	}
	return res.StatusCode
}

func signed(challenge string) string {
	b, _ := base64.RawURLEncoding.DecodeString(challenge)
	return string(b)
}

type asked struct {
	Challenge string
	User      struct{ ID, Name string }
	Known     []string
}

func (p *person) ask(by rec) (int, asked) {
	p.s.t.Helper()
	var c asked
	status := p.call("POST", "/auth/passkeys/challenge", by, &c)
	return status, c
}

func (p *person) create(by rec) int {
	p.s.t.Helper()
	status, c := p.ask(by)
	if status != http.StatusOK {
		return status
	}
	p.device.User = c.User.ID
	return p.call("POST", "/auth/passkeys", p.device.Create(signed(c.Challenge)), nil)
}

func (p *person) signIn() int {
	p.s.t.Helper()
	var c asked
	p.call("POST", "/auth/signin/challenge", rec{}, &c)
	return p.call("POST", "/auth/signin", p.device.Use(signed(c.Challenge)), nil)
}

func (p *person) link(invite bool) string {
	p.s.t.Helper()
	var out struct{ Link string }
	if status := p.call("POST", "/auth/links", rec{"invite": invite}, &out); status != http.StatusOK {
		p.s.t.Fatalf("make a link: %d", status)
	}
	_, token, _ := strings.Cut(out.Link, "#")
	return token
}

func (p *person) isSignedIn() bool {
	p.s.t.Helper()
	return p.call("GET", "/auth/account.json", nil, nil) == http.StatusOK
}

func (s *passkeyServer) expect(what string, got, want int) {
	s.t.Helper()
	if got != want {
		s.t.Errorf("%s: status %d, want %d", what, got, want)
	}
}

func (s *passkeyServer) owner() *person {
	s.t.Helper()
	p := s.person()
	if status := p.create(rec{"signUp": true, "name": "Alice"}); status != http.StatusOK {
		s.t.Fatalf("sign up: %d", status)
	}
	return p
}

func TestAnyoneCanSignUp(t *testing.T) {
	s := newPasskeyServer(t)
	alice, bob := s.owner(), s.person()
	s.expect("no name", bob.create(rec{"signUp": true, "name": " "}), 422)
	s.expect("not asking for an account", bob.create(rec{"name": "Bob"}), 401)
	s.expect("an unknown passkey", bob.signIn(), 422)
	s.expect("sign up", bob.create(rec{"signUp": true, "name": "Bob"}), 200)
	if !alice.isSignedIn() || !bob.isSignedIn() {
		t.Error("not signed in after creating the account")
	}
	if s.sync.scope(alice.Client) == s.sync.scope(bob.Client) {
		t.Error("they share an account")
	}

	alice.call("POST", "/auth/logout", nil, nil)
	if alice.isSignedIn() {
		t.Error("still signed in")
	}
	s.expect("sign in", alice.signIn(), 200)
	if !alice.isSignedIn() {
		t.Error("not signed in")
	}
}

func TestSignUpCanBeClosed(t *testing.T) {
	s := newPasskeyServer(t)
	alice, eve := s.owner(), s.person()
	_, early := eve.ask(rec{"signUp": true, "name": "Eve"})
	s.app.inviteOnly = true
	s.expect("begun before", eve.call("POST", "/auth/passkeys", eve.device.Create(signed(early.Challenge)), nil), 422)
	s.expect("sign up", eve.create(rec{"signUp": true, "name": "Eve"}), 422)
	s.expect("invited", eve.create(rec{"link": alice.link(true), "name": "Eve"}), 200)
}

func TestChallengesWorkOnceAndNotForLong(t *testing.T) {
	s := newPasskeyServer(t)
	alice := s.owner()
	var c asked
	alice.call("POST", "/auth/signin/challenge", rec{}, &c)
	answer := alice.device.Use(signed(c.Challenge))
	s.expect("first", alice.call("POST", "/auth/signin", answer, nil), 200)
	s.expect("replayed", s.person().call("POST", "/auth/signin", answer, nil), 422)

	_, c = alice.ask(rec{})
	s.expect("signing in with a challenge for a new passkey", alice.call("POST", "/auth/signin", alice.device.Use(signed(c.Challenge)), nil), 422)

	alice.call("POST", "/auth/signin/challenge", rec{}, &c)
	s.app.now = func() time.Time { return time.Now().Add(challengeLife + time.Second) }
	s.expect("late", alice.call("POST", "/auth/signin", alice.device.Use(signed(c.Challenge)), nil), 422)
}

func TestLinkAddsADevice(t *testing.T) {
	s := newPasskeyServer(t)
	alice := s.owner()
	token := alice.link(false)
	laptop := s.person()
	var target struct {
		Invitation bool
		Name       string
	}
	s.expect("check", laptop.call("POST", "/auth/links/check", rec{"link": token}, &target), 200)
	if target.Invitation || target.Name != "Alice" {
		t.Errorf("the link is for %+v", target)
	}
	s.expect("add", laptop.create(rec{"link": token}), 200)
	if a, b := s.sync.scope(alice.Client), s.sync.scope(laptop.Client); a != b {
		t.Errorf("different accounts: %s and %s", a, b)
	}
	s.expect("the link again", s.person().create(rec{"link": token}), 422)

	late := alice.link(false)
	s.app.now = func() time.Time { return time.Now().Add(deviceLife + time.Second) }
	s.expect("an old link", s.person().create(rec{"link": late}), 422)
}

func TestRemovingAPasskeySignsItsDevicesOut(t *testing.T) {
	s := newPasskeyServer(t)
	alice, laptop := s.owner(), s.person()
	path := func(p *person) string { return "/auth/passkeys/" + p.device.ID.String() }
	s.expect("the only one", alice.call("DELETE", path(alice), nil, nil), 422)
	laptop.create(rec{"link": alice.link(false)})
	waiting := laptop.link(false)

	bob := s.person()
	bob.create(rec{"link": alice.link(true), "name": "Bob"})
	s.expect("someone else's", bob.call("DELETE", path(laptop), nil, nil), 422)

	s.expect("remove", alice.call("DELETE", path(laptop), nil, nil), 200)
	if laptop.isSignedIn() || !alice.isSignedIn() || !bob.isSignedIn() {
		t.Error("only the laptop should be signed out")
	}
	s.expect("sign in with it", laptop.signIn(), 422)
	s.expect("a link it made before", laptop.create(rec{"link": waiting}), 422)
}

func TestInvitationsComeFromTheFirstAccount(t *testing.T) {
	s := newPasskeyServer(t)
	alice, bob := s.owner(), s.person()
	s.expect("signed out", bob.call("POST", "/auth/links", rec{"invite": true}, nil), 401)
	invitation := alice.link(true)
	s.expect("join", bob.create(rec{"link": invitation, "name": "Bob"}), 200)
	if s.sync.scope(alice.Client) == s.sync.scope(bob.Client) {
		t.Error("they share an account")
	}
	s.expect("used", s.person().create(rec{"link": invitation, "name": "Eve"}), 422)
	s.expect("bob invites", bob.call("POST", "/auth/links", rec{"invite": true}, nil), 422)
	s.expect("bob's own device", s.person().create(rec{"link": bob.link(false)}), 200)
}

// A challenge for adding to the signed-in account is no use to another one.
func TestAddingAPasskeyTakesTheSameSession(t *testing.T) {
	s := newPasskeyServer(t)
	alice, bob := s.owner(), s.person()
	bob.create(rec{"link": alice.link(true), "name": "Bob"})
	_, c := alice.ask(rec{})
	if len(c.Known) != 1 || c.Known[0] != alice.device.ID.String() {
		t.Errorf("known: %v", c.Known)
	}
	other := passkeytest.New(s.site)
	s.expect("bob answers", bob.call("POST", "/auth/passkeys", other.Create(signed(c.Challenge)), nil), 401)
	_, c = alice.ask(rec{})
	s.expect("alice answers", alice.call("POST", "/auth/passkeys", other.Create(signed(c.Challenge)), nil), 200)
	_, c = alice.ask(rec{})
	s.expect("the same passkey twice", alice.call("POST", "/auth/passkeys", other.Create(signed(c.Challenge)), nil), 422)
}

func TestRecover(t *testing.T) {
	s := newPasskeyServer(t)
	alice := s.owner()
	if _, err := s.app.recover(context.Background(), "Bob"); err == nil {
		t.Error("made a link for nobody")
	}
	text, err := s.app.recover(context.Background(), "alice")
	if err != nil {
		t.Fatal(err)
	}
	_, token, _ := strings.Cut(strings.TrimSpace(text), "#")
	phone := s.person()
	s.expect("recover", phone.create(rec{"link": token}), 200)
	if s.sync.scope(alice.Client) != s.sync.scope(phone.Client) {
		t.Error("another account")
	}
}

func TestOldDatabaseGetsPasskeys(t *testing.T) {
	path := filepath.Join(t.TempDir(), "old.db")
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`
		CREATE TABLE users (id INTEGER PRIMARY KEY, issuer TEXT NOT NULL, sub TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', UNIQUE (issuer, sub));
		CREATE TABLE sessions (token_hash BLOB PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), expires_at INTEGER NOT NULL);
		INSERT INTO users VALUES (1, 'https://id.example.com', 'x', 'Alice');
		INSERT INTO sessions VALUES (x'01', 1, 99999999999)`); err != nil {
		t.Fatal(err)
	}
	db.Close()
	for range 2 { // the second time there is nothing to add
		db, _, err := openDB(path)
		if err != nil {
			t.Fatal(err)
		}
		var n int
		if err := db.QueryRow(`SELECT COUNT(*) FROM sessions WHERE passkey_id IS NULL`).Scan(&n); err != nil || n != 1 {
			t.Fatalf("%d sessions, %v", n, err)
		}
		db.Close()
	}
}

func TestLoadConfig(t *testing.T) {
	const u, issuer, client = "WORKOUT_URL=https://w.example.com", "WORKOUT_OIDC_ISSUER=https://id.example.com", "WORKOUT_OIDC_CLIENT_ID=x"
	for vars, ok := range map[string]bool{
		"": false, u: false, u + " " + issuer: false,
		u + " " + issuer + " " + client:                         true,
		u + " WORKOUT_PASSKEYS=on":                              true,
		u + " WORKOUT_PASSKEYS=on " + issuer:                    false,
		u + " WORKOUT_PASSKEYS=on " + issuer + " " + client:     true,
		u + " WORKOUT_PASSKEYS=on WORKOUT_SIGNUP=closed":        false,
		"WORKOUT_URL=http://w.example.com WORKOUT_PASSKEYS=on":  false,
		"WORKOUT_URL=http://localhost:8080 WORKOUT_PASSKEYS=on": true,
	} {
		t.Run(vars, func(t *testing.T) {
			for _, name := range []string{"URL", "OIDC_ISSUER", "OIDC_CLIENT_ID", "PASSKEYS", "SIGNUP"} {
				t.Setenv("WORKOUT_"+name, "")
			}
			for _, v := range strings.Fields(vars) {
				name, value, _ := strings.Cut(v, "=")
				t.Setenv(name, value)
			}
			if _, err := loadConfig(); (err == nil) != ok {
				t.Errorf("got %v", err)
			}
		})
	}
}
