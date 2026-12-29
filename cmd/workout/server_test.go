package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	workout "github.com/SimonSchneider/workout"
)

// ---- a stand-in OpenID Connect provider --------------------------------

// fakeProvider approves every sign-in as the user in sub, and checks that
// the server under test plays its side of the flow correctly.
type fakeProvider struct {
	*httptest.Server
	mu         sync.Mutex
	sub, name  string
	challenges map[string]string // code -> PKCE challenge
}

func newFakeProvider(t *testing.T) *fakeProvider {
	p := &fakeProvider{sub: "alice", name: "Alice", challenges: map[string]string{}}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /.well-known/openid-configuration", func(w http.ResponseWriter, r *http.Request) {
		json.NewEncoder(w).Encode(map[string]string{
			"issuer":                 p.URL,
			"authorization_endpoint": p.URL + "/authorize",
			"token_endpoint":         p.URL + "/token",
			"userinfo_endpoint":      p.URL + "/userinfo",
		})
	})
	mux.HandleFunc("GET /authorize", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		if q.Get("client_id") != "app" || q.Get("response_type") != "code" || q.Get("code_challenge_method") != "S256" {
			http.Error(w, "bad authorize request", http.StatusBadRequest)
			return
		}
		p.mu.Lock()
		code := fmt.Sprintf("code-%s-%d", p.sub, len(p.challenges))
		p.challenges[code] = q.Get("code_challenge")
		p.mu.Unlock()
		back := q.Get("redirect_uri") + "?" + url.Values{"code": {code}, "state": {q.Get("state")}}.Encode()
		http.Redirect(w, r, back, http.StatusFound)
	})
	mux.HandleFunc("POST /token", func(w http.ResponseWriter, r *http.Request) {
		id, secret, _ := r.BasicAuth()
		code := r.FormValue("code")
		sum := sha256.Sum256([]byte(r.FormValue("code_verifier")))
		p.mu.Lock()
		challenge, known := p.challenges[code]
		delete(p.challenges, code) // a code works once
		p.mu.Unlock()
		if id != "app" || secret != "secret" || !known ||
			base64.RawURLEncoding.EncodeToString(sum[:]) != challenge ||
			r.FormValue("grant_type") != "authorization_code" {
			http.Error(w, "bad token request", http.StatusBadRequest)
			return
		}
		sub := strings.Split(code, "-")[1]
		json.NewEncoder(w).Encode(map[string]string{"access_token": "token-" + sub, "token_type": "Bearer"})
	})
	mux.HandleFunc("GET /userinfo", func(w http.ResponseWriter, r *http.Request) {
		sub, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer token-")
		if !ok {
			http.Error(w, "no token", http.StatusUnauthorized)
			return
		}
		json.NewEncoder(w).Encode(map[string]string{"sub": sub, "name": p.name})
	})
	p.Server = httptest.NewServer(mux)
	t.Cleanup(p.Close)
	return p
}

// ---- helpers ------------------------------------------------------------

type harness struct {
	t        *testing.T
	url      string
	provider *fakeProvider
	dbPath   string
}

func newEnv(t *testing.T) *harness {
	return newEnvWith(t, newFakeProvider(t))
}

// newEnvWith is a server with a new database, for an existing provider.
func newEnvWith(t *testing.T, provider *fakeProvider) *harness {
	dbPath := filepath.Join(t.TempDir(), "test db.sqlite")
	db, instance, err := openDB(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })

	var handler http.Handler
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		handler.ServeHTTP(w, r)
	}))
	t.Cleanup(server.Close)
	handler = newApp(config{
		baseURL:      server.URL,
		issuer:       provider.URL,
		clientID:     "app",
		clientSecret: "secret",
	}, db, instance).handler(workout.Web)
	return &harness{t, server.URL, provider, dbPath}
}

// signIn returns a browser-like client that has gone through the sign-in flow.
func (e *harness) signIn(sub string) *http.Client {
	e.t.Helper()
	e.provider.mu.Lock()
	e.provider.sub = sub
	e.provider.mu.Unlock()
	jar, _ := cookiejar.New(nil)
	client := &http.Client{Jar: jar}
	res, err := client.Get(e.url + "/auth/login")
	if err != nil {
		e.t.Fatal(err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK || res.Request.URL.String() != e.url+"/" {
		e.t.Fatalf("sign-in ended at %s with %s", res.Request.URL, res.Status)
	}
	return client
}

type rec = map[string]any

// call does one POST /api/sync and returns the status and decoded answer.
func (e *harness) call(client *http.Client, scope string, cursor int64, records ...rec) (int, syncResponse) {
	e.t.Helper()
	if records == nil {
		records = []rec{}
	}
	body, _ := json.Marshal(map[string]any{"scope": scope, "cursor": cursor, "records": records})
	res, err := client.Post(e.url+"/api/sync", "application/json", bytes.NewReader(body))
	if err != nil {
		e.t.Fatal(err)
	}
	defer res.Body.Close()
	var out syncResponse
	if err := json.NewDecoder(res.Body).Decode(&out); err != nil {
		e.t.Fatalf("decode %s answer: %v", res.Status, err)
	}
	return res.StatusCode, out
}

// scope asks the server which scope this client belongs to.
func (e *harness) scope(client *http.Client) string {
	e.t.Helper()
	status, res := e.call(client, "", 0)
	if status != http.StatusConflict || res.Scope == "" {
		e.t.Fatalf("expected 409 with a scope, got %d %+v", status, res)
	}
	return res.Scope
}

// pull returns everything the server holds for this client, by record id.
func (e *harness) pull(client *http.Client, scope string) map[string]rec {
	e.t.Helper()
	out := map[string]rec{}
	var cursor int64
	for {
		status, res := e.call(client, scope, cursor)
		if status != http.StatusOK {
			e.t.Fatalf("pull: status %d", status)
		}
		for _, raw := range res.Records {
			var r rec
			if err := json.Unmarshal(raw, &r); err != nil {
				e.t.Fatal(err)
			}
			out[r["id"].(string)] = r
		}
		cursor = res.Cursor
		if !res.More {
			return out
		}
	}
}

func set(id string, updatedAt int64, weight float64) rec {
	return rec{"id": id, "type": "set", "updatedAt": updatedAt, "deleted": false, "weight": weight}
}

// ---- tests ----------------------------------------------------------------

func TestSyncNeedsSignIn(t *testing.T) {
	e := newEnv(t)
	status, _ := e.call(http.DefaultClient, "", 0)
	if status != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401", status)
	}
}

func TestTwoDevicesStayInStep(t *testing.T) {
	e := newEnv(t)
	phone := e.signIn("alice")
	scope := e.scope(phone)

	a := set("a", 100, 60)
	a["dirty"] = true
	status, res := e.call(phone, scope, 0, a, set("b", 100, 62.5))
	if status != http.StatusOK || res.Cursor != 2 || len(res.Records) != 2 || res.More {
		t.Fatalf("push: %d %+v", status, res)
	}
	// Nothing new since the cursor the phone just got.
	if _, res := e.call(phone, scope, res.Cursor); len(res.Records) != 0 || res.Cursor != 2 {
		t.Fatalf("second sync should be empty: %+v", res)
	}

	laptop := e.signIn("alice")
	if got := e.scope(laptop); got != scope {
		t.Fatalf("same user, different scope: %q vs %q", got, scope)
	}
	got := e.pull(laptop, scope)
	if len(got) != 2 || got["b"]["weight"] != 62.5 || got["a"]["type"] != "set" {
		t.Fatalf("laptop pulled %v", got)
	}
	if _, has := got["a"]["dirty"]; has {
		t.Error("dirty should not be stored")
	}

	// The laptop changes one record; the phone picks up only that one.
	e.call(laptop, scope, 2, set("a", 200, 65))
	_, res = e.call(phone, scope, 2)
	if len(res.Records) != 1 || res.Cursor != 3 {
		t.Fatalf("phone should see one change: %+v", res)
	}
	if got := e.pull(phone, scope); got["a"]["weight"] != 65.0 {
		t.Fatalf("a = %v", got["a"])
	}
}

func TestLastWriteWins(t *testing.T) {
	e := newEnv(t)
	c := e.signIn("alice")
	scope := e.scope(c)
	deleted := func(id string, updatedAt int64) rec {
		r := set(id, updatedAt, 0)
		r["deleted"] = true
		return r
	}

	e.call(c, scope, 0, set("a", 100, 60), set("b", 100, 60), set("c", 100, 60), deleted("d", 100))
	e.call(c, scope, 0,
		set("a", 99, 1),    // older: ignored
		set("b", 101, 2),   // newer: wins
		deleted("c", 100),  // tie, delete: wins
		set("d", 100, 3),   // tie, not a delete: ignored
		rec{"id": "x"},     // no type: skipped
		rec{"type": "set"}, // no id: skipped
		set("e", 100, 4),   // new
	)
	got := e.pull(c, scope)
	if len(got) != 5 {
		t.Fatalf("want 5 records, got %v", got)
	}
	if got["a"]["weight"] != 60.0 || got["b"]["weight"] != 2.0 || got["e"]["weight"] != 4.0 {
		t.Errorf("weights: a=%v b=%v e=%v", got["a"]["weight"], got["b"]["weight"], got["e"]["weight"])
	}
	if got["c"]["deleted"] != true || got["d"]["deleted"] != true {
		t.Errorf("deletes: c=%v d=%v", got["c"]["deleted"], got["d"]["deleted"])
	}
}

func TestUsersAreSeparate(t *testing.T) {
	e := newEnv(t)
	alice := e.signIn("alice")
	aliceScope := e.scope(alice)
	e.call(alice, aliceScope, 0, set("a", 100, 60))

	bob := e.signIn("bob")
	bobScope := e.scope(bob)
	if bobScope == aliceScope {
		t.Fatal("two users share a scope")
	}
	if got := e.pull(bob, bobScope); len(got) != 0 {
		t.Fatalf("bob sees %v", got)
	}
	// Bob can use the same record id without touching Alice's record.
	e.call(bob, bobScope, 0, set("a", 500, 1))
	if got := e.pull(alice, aliceScope); got["a"]["weight"] != 60.0 {
		t.Fatalf("alice's record changed: %v", got["a"])
	}
	// A scope that is not the caller's own is refused, not served.
	if status, _ := e.call(bob, aliceScope, 0); status != http.StatusConflict {
		t.Fatalf("bob with alice's scope: status %d, want 409", status)
	}
}

func TestAccountNamesThePerson(t *testing.T) {
	e := newEnv(t)
	alice, bob := e.signIn("alice"), e.signIn("bob")
	status, asked := e.call(alice, "", 0)
	if status != http.StatusConflict || asked.Account == "" {
		t.Fatalf("expected 409 with an account, got %d %+v", status, asked)
	}
	if status, res := e.call(alice, asked.Scope, 0); status != http.StatusOK || res.Account != asked.Account {
		t.Fatalf("sync: %d, account %q, the 409 said %q", status, res.Account, asked.Account)
	}
	if _, res := e.call(bob, "", 0); res.Account == "" || res.Account == asked.Account {
		t.Fatalf("bob's account is %q, alice's %q", res.Account, asked.Account)
	}

	// Set up afresh, and signed in to in another order: the scope changes,
	// the account does not.
	fresh := newEnvWith(t, e.provider)
	fresh.signIn("bob")
	_, again := fresh.call(fresh.signIn("alice"), "", 0)
	if again.Account != asked.Account || again.Scope == asked.Scope {
		t.Fatalf("on a new database: %+v, before: %+v", again, asked)
	}
}

func TestLargePullComesInPages(t *testing.T) {
	e := newEnv(t)
	c := e.signIn("alice")
	scope := e.scope(c)
	const total = pageSize*2 + 50
	batch := make([]rec, 0, 500)
	for i := range total {
		batch = append(batch, set(fmt.Sprintf("s%05d", i), 100, float64(i)))
		if len(batch) == 500 || i == total-1 {
			if status, _ := e.call(c, scope, 1<<40, batch...); status != http.StatusOK {
				t.Fatalf("push: status %d", status)
			}
			batch = batch[:0]
		}
	}
	status, first := e.call(c, scope, 0)
	if status != http.StatusOK || len(first.Records) != pageSize || !first.More || first.Cursor != pageSize {
		t.Fatalf("first page: %d records, more=%v, cursor=%d", len(first.Records), first.More, first.Cursor)
	}
	if got := e.pull(c, scope); len(got) != total {
		t.Fatalf("pulled %d of %d", len(got), total)
	}
}

func TestSignOut(t *testing.T) {
	e := newEnv(t)
	c := e.signIn("alice")
	scope := e.scope(c)
	res, err := c.Post(e.url+"/auth/logout", "", nil)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusNoContent {
		t.Fatalf("logout: %s", res.Status)
	}
	if status, _ := e.call(c, scope, 0); status != http.StatusUnauthorized {
		t.Fatalf("after logout: status %d, want 401", status)
	}
}

func TestCallbackNeedsMatchingState(t *testing.T) {
	e := newEnv(t)
	jar, _ := cookiejar.New(nil)
	c := &http.Client{Jar: jar, CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse // stop before the provider
	}}
	res, err := c.Get(e.url + "/auth/login")
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()

	for _, query := range []string{"code=x&state=wrong", "code=x", "code=x&state="} {
		res, err := c.Get(e.url + "/auth/callback?" + query)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode != http.StatusBadGateway {
			t.Errorf("callback?%s: %s, want 502", query, res.Status)
		}
	}
	if status, _ := e.call(c, "", 0); status != http.StatusUnauthorized {
		t.Fatalf("a failed callback signed the client in (status %d)", status)
	}
}

func TestPostFromAnotherSiteIsRefused(t *testing.T) {
	e := newEnv(t)
	c := e.signIn("alice")
	req, _ := http.NewRequest(http.MethodPost, e.url+"/api/sync", strings.NewReader(`{}`))
	req.Header.Set("Sec-Fetch-Site", "cross-site")
	res, err := c.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("status %s, want 403", res.Status)
	}
}

func TestServesTheWebApp(t *testing.T) {
	e := newEnv(t)
	get := func(path string, header ...string) *http.Response {
		req, _ := http.NewRequest(http.MethodGet, e.url+path, nil)
		if len(header) == 2 {
			req.Header.Set(header[0], header[1])
		}
		res, err := http.DefaultTransport.RoundTrip(req) // no redirect following
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { res.Body.Close() })
		return res
	}
	for path, wantType := range map[string]string{
		"/":                     "text/html",
		"/index.html":           "text/html",
		"/src/app.js":           "text/javascript",
		"/styles.css":           "text/css",
		"/dashboard.css":        "text/css",
		"/manifest.webmanifest": "application/manifest+json",
		"/icon-192.png":         "image/png",
	} {
		res := get(path)
		if res.StatusCode != http.StatusOK || !strings.HasPrefix(res.Header.Get("Content-Type"), wantType) {
			t.Errorf("%s: %s %q, want 200 %s", path, res.Status, res.Header.Get("Content-Type"), wantType)
		}
	}
	for _, path := range []string{"/go.mod", "/web.go", "/cmd/workout/main.go", "/src", "/api/sync", "/nope"} {
		if res := get(path); res.StatusCode != http.StatusNotFound {
			t.Errorf("%s: %s, want 404", path, res.Status)
		}
	}

	res := get("/")
	body, _ := io.ReadAll(res.Body)
	etag := res.Header.Get("ETag")
	if !bytes.Contains(body, []byte("src/app.js")) || etag == "" {
		t.Fatalf("index: etag %q, body %q", etag, body)
	}
	if res := get("/", "If-None-Match", etag); res.StatusCode != http.StatusNotModified {
		t.Errorf("revalidation: %s, want 304", res.Status)
	}
}

func TestDatabaseKeepsItsInstanceID(t *testing.T) {
	path := filepath.Join(t.TempDir(), "w.db")
	open := func(path string) string {
		db, instance, err := openDB(path)
		if err != nil {
			t.Fatal(err)
		}
		db.Close()
		return instance
	}
	first := open(path)
	if again := open(path); again != first || first == "" {
		t.Fatalf("instance changed on reopen: %q then %q", first, again)
	}
	if other := open(filepath.Join(t.TempDir(), "other.db")); other == first {
		t.Fatal("two databases share an instance id")
	}
}
