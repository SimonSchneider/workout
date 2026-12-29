// Package passkey checks what browsers answer when people create a passkey or
// sign in with one (the WebAuthn standard).
//
// It leaves out attestation, which says what make of device a passkey is on:
// anyone may use any device here. It also leaves out signature counters, as
// passkeys that sync between devices don't have them.
package passkey

import (
	"bytes"
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/x509"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/url"
)

// ErrInvalid means that an answer proves nothing.
var ErrInvalid = errors.New("invalid passkey")

// Site is the website that passkeys are for. A passkey never works on another.
type Site struct {
	ID     string // its host name
	Origin string // as browsers write it, such as "https://workout.example.com"
}

// NewSite returns an error for addresses where browsers don't do passkeys.
func NewSite(public *url.URL) (Site, error) {
	host := public.Hostname()
	if net.ParseIP(host) != nil {
		return Site{}, errors.New("passkeys need a host name, not an IP address")
	}
	if public.Scheme != "https" && host != "localhost" {
		return Site{}, errors.New("passkeys need https")
	}
	origin := public.Scheme + "://" + public.Host
	if port := public.Port(); public.Scheme == "https" && port == "443" || public.Scheme == "http" && port == "80" {
		origin = public.Scheme + "://" + host
	}
	return Site{ID: host, Origin: origin}, nil
}

// Bytes are sent as base64url without padding.
type Bytes []byte

func (b Bytes) MarshalJSON() ([]byte, error) { return json.Marshal(b.String()) }

func (b *Bytes) UnmarshalJSON(data []byte) error {
	var s string
	if err := json.Unmarshal(data, &s); err != nil {
		return err
	}
	out, err := base64.RawURLEncoding.DecodeString(s)
	*b = out
	return err
}

func (b Bytes) String() string { return base64.RawURLEncoding.EncodeToString(b) }

// Created is the browser's answer to creating a passkey.
type Created struct {
	ID                Bytes `json:"id"`
	ClientData        Bytes `json:"clientData"`
	AuthenticatorData Bytes `json:"authenticatorData"`
	PublicKey         Bytes `json:"publicKey"` // as SubjectPublicKeyInfo
}

// Used is the browser's answer to signing in with a passkey.
type Used struct {
	ID                Bytes `json:"id"`
	ClientData        Bytes `json:"clientData"`
	AuthenticatorData Bytes `json:"authenticatorData"`
	Signature         Bytes `json:"signature"`
	User              Bytes `json:"user"` // the id that the passkey was created for
}

type clientData struct {
	Type        string `json:"type"`
	Challenge   string `json:"challenge"`
	Origin      string `json:"origin"`
	CrossOrigin bool   `json:"crossOrigin"`
}

// Challenge says which challenge the browser claims to answer. The caller
// makes sure that it's one of ours, and is only answered once.
func Challenge(data Bytes) string {
	var c clientData
	json.Unmarshal(data, &c)
	return c.Challenge
}

// Create checks a new passkey.
//
// The public key comes from the browser separately from the signed parts. That's
// as good as reading it from them: without attestation nothing vouches for
// either, and people who send a wrong one only lock themselves out.
func (s Site) Create(challenge string, a Created) error {
	if err := s.check("webauthn.create", challenge, a.ClientData, a.AuthenticatorData); err != nil {
		return err
	}
	if len(a.ID) < 16 || len(a.ID) > 1023 {
		return fmt.Errorf("%w: an id of %d bytes", ErrInvalid, len(a.ID))
	}
	// After the flags and a counter come the make of the device, the length of
	// the id, and the id.
	const at = headerLength + 16
	d := a.AuthenticatorData
	if d[32]&flagCreated == 0 || len(d) < at+2 {
		return fmt.Errorf("%w: no new passkey", ErrInvalid)
	}
	n := int(binary.BigEndian.Uint16(d[at:]))
	if len(d) < at+2+n || !bytes.Equal(d[at+2:at+2+n], a.ID) {
		return fmt.Errorf("%w: another id", ErrInvalid)
	}
	_, err := parseKey(a.PublicKey)
	return err
}

// Use checks that whoever is signing in has the passkey with this public key.
func (s Site) Use(challenge string, publicKey []byte, a Used) error {
	if err := s.check("webauthn.get", challenge, a.ClientData, a.AuthenticatorData); err != nil {
		return err
	}
	key, err := parseKey(publicKey)
	if err != nil {
		return err
	}
	client := sha256.Sum256(a.ClientData)
	signed := sha256.Sum256(append(bytes.Clone(a.AuthenticatorData), client[:]...))
	ok := false
	switch key := key.(type) {
	case *ecdsa.PublicKey:
		ok = ecdsa.VerifyASN1(key, signed[:], a.Signature)
	case *rsa.PublicKey:
		ok = rsa.VerifyPKCS1v15(key, crypto.SHA256, signed[:], a.Signature) == nil
	}
	if !ok {
		return fmt.Errorf("%w: wrong signature", ErrInvalid)
	}
	return nil
}

const (
	headerLength = 32 + 1 + 4 // hash of the site's id, flags, counter

	flagPresent  = 1 << 0 // someone touched the device
	flagVerified = 1 << 2 // and proved to be its user, by face, finger or code
	flagCreated  = 1 << 6 // the data holds a new passkey
)

func (s Site) check(kind, challenge string, client, authenticator Bytes) error {
	var c clientData
	if err := json.Unmarshal(client, &c); err != nil {
		return fmt.Errorf("%w: %v", ErrInvalid, err)
	}
	id := sha256.Sum256([]byte(s.ID))
	switch {
	case c.Type != kind:
		return fmt.Errorf("%w: it's for %q", ErrInvalid, c.Type)
	case challenge == "" || subtle.ConstantTimeCompare([]byte(c.Challenge), []byte(challenge)) != 1:
		return fmt.Errorf("%w: another challenge", ErrInvalid)
	case c.Origin != s.Origin || c.CrossOrigin:
		return fmt.Errorf("%w: it was made on %q", ErrInvalid, c.Origin)
	case len(authenticator) < headerLength || !bytes.Equal(authenticator[:32], id[:]):
		return fmt.Errorf("%w: it's for another site", ErrInvalid)
	case authenticator[32]&flagPresent == 0 || authenticator[32]&flagVerified == 0:
		return fmt.Errorf("%w: the device didn't check who is using it", ErrInvalid)
	}
	return nil
}

// parseKey accepts the kinds of keys that the web app asks for: ES256, and
// RS256 for Windows.
func parseKey(der []byte) (crypto.PublicKey, error) {
	key, err := x509.ParsePKIXPublicKey(der)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalid, err)
	}
	switch key := key.(type) {
	case *ecdsa.PublicKey:
		if key.Curve == elliptic.P256() {
			return key, nil
		}
	case *rsa.PublicKey:
		if n := key.N.BitLen(); n >= 2048 && n <= 4096 {
			return key, nil
		}
	}
	return nil, fmt.Errorf("%w: an unknown kind of key", ErrInvalid)
}
