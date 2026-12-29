package passkey_test

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"errors"
	"net/url"
	"testing"

	"github.com/SimonSchneider/workout/internal/passkey"
	"github.com/SimonSchneider/workout/internal/passkeytest"
)

var site = passkey.Site{ID: "workout.example.com", Origin: "https://workout.example.com"}

const text = "a challenge"

var challenge = passkey.Bytes(text).String()

func TestPasskeysWork(t *testing.T) {
	windows := passkeytest.New(site)
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	windows.Key = key
	for _, d := range []*passkeytest.Device{passkeytest.New(site), windows} {
		c := d.Create(text)
		if err := site.Create(challenge, c); err != nil {
			t.Errorf("%T: %v", d.Key, err)
		}
		if err := site.Use(challenge, c.PublicKey, d.Use(text)); err != nil {
			t.Errorf("%T: %v", d.Key, err)
		}
	}
}

func TestCreateRefuses(t *testing.T) {
	for name, tamper := range map[string]func(*passkeytest.Device, *passkey.Created){
		"an answer to another challenge": func(d *passkeytest.Device, c *passkey.Created) { *c = d.Create("another") },
		"an answer to signing in":        func(d *passkeytest.Device, c *passkey.Created) { c.ClientData = d.Use(text).ClientData },
		"another website": func(d *passkeytest.Device, c *passkey.Created) {
			d.Site.Origin = "https://evil.example"
			*c = d.Create(text)
		},
		"another site's id":         func(d *passkeytest.Device, c *passkey.Created) { d.Site.ID = "evil.example"; *c = d.Create(text) },
		"no check of the person":    func(d *passkeytest.Device, c *passkey.Created) { d.Flags = 1; *c = d.Create(text) },
		"nobody present":            func(d *passkeytest.Device, c *passkey.Created) { d.Flags = 4; *c = d.Create(text) },
		"another id":                func(d *passkeytest.Device, c *passkey.Created) { c.ID = passkey.Bytes("another id, just as long!!") },
		"a short id":                func(d *passkeytest.Device, c *passkey.Created) { d.ID = passkey.Bytes("short"); *c = d.Create(text) },
		"no new passkey":            func(d *passkeytest.Device, c *passkey.Created) { c.AuthenticatorData = d.Use(text).AuthenticatorData },
		"data that's cut off":       func(d *passkeytest.Device, c *passkey.Created) { c.AuthenticatorData = c.AuthenticatorData[:60] },
		"no data":                   func(d *passkeytest.Device, c *passkey.Created) { *c = passkey.Created{} },
		"something else than a key": func(d *passkeytest.Device, c *passkey.Created) { c.PublicKey = passkey.Bytes("key") },
		"a kind of key we didn't ask for": func(d *passkeytest.Device, c *passkey.Created) {
			d.Key, _ = ecdsa.GenerateKey(elliptic.P384(), rand.Reader)
			*c = d.Create(text)
		},
	} {
		d := passkeytest.New(site)
		c := d.Create(text)
		tamper(d, &c)
		if err := site.Create(challenge, c); !errors.Is(err, passkey.ErrInvalid) {
			t.Errorf("%s: got %v", name, err)
		}
	}
}

func TestUseRefuses(t *testing.T) {
	for name, tamper := range map[string]func(*passkeytest.Device, *passkey.Used){
		"an answer to another challenge": func(d *passkeytest.Device, u *passkey.Used) { *u = d.Use("another") },
		"an answer to creating one":      func(d *passkeytest.Device, u *passkey.Used) { u.ClientData = d.Create(text).ClientData },
		"another website":                func(d *passkeytest.Device, u *passkey.Used) { d.Site.Origin = "https://evil.example"; *u = d.Use(text) },
		"another site's id":              func(d *passkeytest.Device, u *passkey.Used) { d.Site.ID = "evil.example"; *u = d.Use(text) },
		"no check of the person":         func(d *passkeytest.Device, u *passkey.Used) { d.Flags = 1; *u = d.Use(text) },
		"another key":                    func(d *passkeytest.Device, u *passkey.Used) { *u = passkeytest.New(site).Use(text) },
		"flags changed after signing":    func(d *passkeytest.Device, u *passkey.Used) { u.AuthenticatorData[32] |= 8 },
		"no signature":                   func(d *passkeytest.Device, u *passkey.Used) { u.Signature = nil },
		"no data":                        func(d *passkeytest.Device, u *passkey.Used) { *u = passkey.Used{} },
	} {
		d := passkeytest.New(site)
		key := d.Create(text).PublicKey
		u := d.Use(text)
		tamper(d, &u)
		if err := site.Use(challenge, key, u); !errors.Is(err, passkey.ErrInvalid) {
			t.Errorf("%s: got %v", name, err)
		}
	}
	if err := site.Use("", passkeytest.New(site).Create("").PublicKey, passkey.Used{ClientData: passkey.Bytes(`{"type":"webauthn.get"}`)}); !errors.Is(err, passkey.ErrInvalid) {
		t.Error("an empty challenge:", err)
	}
}

func TestNewSite(t *testing.T) {
	for address, want := range map[string]passkey.Site{
		"https://workout.example.com":      site,
		"https://workout.example.com:443":  site,
		"https://workout.example.com:8443": {ID: "workout.example.com", Origin: "https://workout.example.com:8443"},
		"http://localhost:8080":            {ID: "localhost", Origin: "http://localhost:8080"},
		"http://workout.example.com":       {},
		"https://192.168.1.2":              {},
		"https://[::1]:8080":               {},
	} {
		u, err := url.Parse(address)
		if err != nil {
			t.Fatal(err)
		}
		got, err := passkey.NewSite(u)
		if got != want || (err == nil) != (want != passkey.Site{}) {
			t.Errorf("%s: got %+v, %v", address, got, err)
		}
	}
}
