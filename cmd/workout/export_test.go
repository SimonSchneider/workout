package main

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
)

// send makes a request as a signed-in browser, and reads the JSON answer.
func (e *harness) send(client *http.Client, method, path string, into any) int {
	e.t.Helper()
	req, _ := http.NewRequest(method, e.url+path, nil)
	res, err := client.Do(req)
	if err != nil {
		e.t.Fatal(err)
	}
	defer res.Body.Close()
	if into != nil {
		if err := json.NewDecoder(res.Body).Decode(into); err != nil {
			e.t.Fatal(err)
		}
	}
	return res.StatusCode
}

func (e *harness) backup(authorization string) (int, string) {
	e.t.Helper()
	req, _ := http.NewRequest(http.MethodGet, e.url+"/api/backup", nil)
	if authorization != "" {
		req.Header.Set("Authorization", authorization)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		e.t.Fatal(err)
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(res.Body)
	return res.StatusCode, string(body)
}

func TestBackupTokenDownloadsOnesOwnRecords(t *testing.T) {
	e := newEnv(t)
	alice, bob := e.signIn("alice"), e.signIn("bob")
	e.call(alice, e.scope(alice), 0,
		rec{"id": "s1", "type": "set", "updatedAt": 1.5, "deleted": false, "weight": 80},
		rec{"id": "s2", "type": "set", "updatedAt": 2, "deleted": true})
	e.call(bob, e.scope(bob), 0, rec{"id": "s3", "type": "set", "updatedAt": 1, "deleted": false})

	var made struct{ Token, Address string }
	if status := e.send(alice, "POST", "/auth/backup-tokens", &made); status != 200 || made.Token == "" || made.Address != e.url+"/api/backup" {
		t.Fatalf("got %d %+v", status, made)
	}
	status, body := e.backup("Bearer " + made.Token)
	var file struct {
		App     string
		Version int
		Records []rec
	}
	if err := json.Unmarshal([]byte(body), &file); err != nil || status != 200 {
		t.Fatalf("%d %v: %s", status, err, body)
	}
	if file.App != "workout" || file.Version != 1 || len(file.Records) != 2 ||
		file.Records[0]["weight"] != 80.0 || file.Records[0]["updatedAt"] != 1.5 || file.Records[1]["deleted"] != true {
		t.Fatalf("got %s", body)
	}

	// It only downloads backups.
	req, _ := http.NewRequest(http.MethodGet, e.url+"/auth/account.json", nil)
	req.Header.Set("Authorization", "Bearer "+made.Token)
	if res, err := http.DefaultClient.Do(req); err != nil || res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("the token opens the account page: %v %v", res, err)
	}

	var account struct{ BackupTokens []backupToken }
	e.send(alice, "GET", "/auth/account.json", &account)
	if len(account.BackupTokens) != 1 || account.BackupTokens[0].UsedAt == 0 {
		t.Fatalf("got %+v", account)
	}
	path := "/auth/backup-tokens/" + account.BackupTokens[0].ID
	e.send(bob, "DELETE", path, nil)
	if status, _ := e.backup("Bearer " + made.Token); status != 200 {
		t.Fatal("someone else removed the token")
	}
	e.send(alice, "DELETE", path, nil)
	if status, _ := e.backup("Bearer " + made.Token); status != 401 {
		t.Fatalf("a removed token still works: %d", status)
	}
}

func TestBackupNeedsAToken(t *testing.T) {
	e := newEnv(t)
	for _, authorization := range []string{"", "Bearer", "Bearer ", "Bearer nope", "Basic nope"} {
		if status, body := e.backup(authorization); status != 401 || strings.Contains(body, "records") {
			t.Errorf("%q: got %d %s", authorization, status, body)
		}
	}
	if status := e.send(http.DefaultClient, "POST", "/auth/backup-tokens", nil); status != 401 {
		t.Errorf("made a token without signing in: %d", status)
	}
}

func TestBackupOfNothing(t *testing.T) {
	e := newEnv(t)
	alice := e.signIn("alice")
	var made struct{ Token string }
	e.send(alice, "POST", "/auth/backup-tokens", &made)
	if status, body := e.backup("bearer " + made.Token); status != 200 || strings.TrimSpace(body) != `{"app":"workout","version":1,"records":[]}` {
		t.Fatalf("got %d %s", status, body)
	}
}
