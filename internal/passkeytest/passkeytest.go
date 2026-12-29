// Package passkeytest is a device with a passkey, for tests.
package passkeytest

import (
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/binary"
	"encoding/json"

	"github.com/SimonSchneider/workout/internal/passkey"
)

// Device has one passkey. Tests change its fields to have it cheat.
type Device struct {
	Site  passkey.Site
	ID    passkey.Bytes
	Key   crypto.Signer
	User  string
	Flags byte
}

// New returns a device that behaves. Its key is ES256.
func New(site passkey.Site) *Device {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		panic(err)
	}
	return &Device{Site: site, ID: passkey.Bytes(rand.Text()), Key: key, Flags: 1 | 4}
}

func (d *Device) clientData(kind, challenge string) passkey.Bytes {
	b, _ := json.Marshal(map[string]any{"type": kind, "challenge": passkey.Bytes(challenge).String(), "origin": d.Site.Origin, "crossOrigin": false})
	return b
}

func (d *Device) header(flags byte) []byte {
	id := sha256.Sum256([]byte(d.Site.ID))
	return append(id[:], flags, 0, 0, 0, 0)
}

// Create answers a challenge for a new passkey.
func (d *Device) Create(challenge string) passkey.Created {
	key, err := x509.MarshalPKIXPublicKey(d.Key.Public())
	if err != nil {
		panic(err)
	}
	data := append(d.header(d.Flags|64), make([]byte, 16)...)
	data = binary.BigEndian.AppendUint16(data, uint16(len(d.ID)))
	return passkey.Created{ID: d.ID, ClientData: d.clientData("webauthn.create", challenge), AuthenticatorData: append(data, d.ID...), PublicKey: key}
}

// Use answers a challenge for signing in.
func (d *Device) Use(challenge string) passkey.Used {
	u := passkey.Used{ID: d.ID, ClientData: d.clientData("webauthn.get", challenge), AuthenticatorData: d.header(d.Flags), User: passkey.Bytes(d.User)}
	client := sha256.Sum256(u.ClientData)
	signed := sha256.Sum256(append(d.header(d.Flags), client[:]...))
	var err error
	if u.Signature, err = d.Key.Sign(rand.Reader, signed[:], crypto.SHA256); err != nil {
		panic(err)
	}
	return u
}
