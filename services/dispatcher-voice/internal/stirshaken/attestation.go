// Package stirshaken builds the STIR/SHAKEN PASSporT (RFC 8225 +
// ATIS-1000074) that US carriers expect on outbound SIP INVITEs.
//
// Three-letter attestation tier:
//
//   • A — full attestation. We know the caller, we own the number,
//        and we authenticated the caller's right to use it. Bridges
//        and IVRs that the customer drives directly: A.
//
//   • B — partial. We know the caller (authenticated tenant + project)
//        but the number is on a third-party trunk we don't control.
//
//   • C — gateway. We're handing off without authentication —
//        rare in our deployment, only legacy SIP forwards.
//
// The signed Identity header carried on the INVITE is:
//
//   Identity: <jws>;info=<x5u>;ppt=shaken;alg=ES256
//
// where <jws> is JWS Compact Serialization (RFC 7515) of:
//
//   header  = { "alg": "ES256", "ppt": "shaken", "typ": "passport",
//               "x5u": "https://certs.com0.dev/<kid>.pem" }
//   payload = { "attest": "A" | "B" | "C",
//               "dest":   { "tn": ["+15555550123"] },
//               "iat":    1714745234,
//               "orig":   { "tn": "+15555550100" },
//               "origid": "<uuid>" }
//
// We sign with a per-tenant ECDSA P-256 key; the public x5u URL points
// at our STI-CA-issued cert chain. Carriers fetch + cache it.

package stirshaken

import (
	"crypto/ecdsa"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"strings"
	"time"

	"github.com/google/uuid"
)

// Attestation is the canonical A/B/C value that carriers consume.
type Attestation string

const (
	AttestationA Attestation = "A"
	AttestationB Attestation = "B"
	AttestationC Attestation = "C"
)

// Signer wraps a per-tenant private key + the cert URL carriers fetch
// to verify. We keep the wiring thin so the same Signer composes into
// both the SIP egress path and a CLI tool that signs ad-hoc PASSporTs
// for testing.
type Signer struct {
	privateKey *ecdsa.PrivateKey
	x5u        string  // public URL of the cert chain (PEM)
	kid        string  // key identifier — usually the cert's SHA-256
}

// NewSigner constructs a Signer. The `x5u` MUST be reachable to the
// receiving carrier; carriers refuse PASSporTs whose cert URL doesn't
// resolve over plain HTTPS.
func NewSigner(privateKey *ecdsa.PrivateKey, x5u, kid string) *Signer {
	return &Signer{privateKey: privateKey, x5u: x5u, kid: kid}
}

// CallContext is the per-call data the signer needs.
type CallContext struct {
	Origin       string      // E.164 of the caller
	Destinations []string    // E.164 of the called party (multiple for forking)
	Attestation  Attestation
	OriginID     string      // unique per-call; we use the message UUID
	IssuedAt     time.Time   // defaults to now()
}

// Sign produces the value of the SIP `Identity` header, including the
// `info=` and `ppt=` parameters carriers expect.
func (s *Signer) Sign(c CallContext) (string, error) {
	if s.privateKey == nil {
		return "", errors.New("stirshaken: signer has no private key")
	}
	if c.Origin == "" || len(c.Destinations) == 0 {
		return "", errors.New("stirshaken: origin + at least one destination required")
	}
	if c.Attestation != AttestationA && c.Attestation != AttestationB && c.Attestation != AttestationC {
		return "", fmt.Errorf("stirshaken: invalid attestation %q", c.Attestation)
	}
	if c.IssuedAt.IsZero() {
		c.IssuedAt = time.Now().UTC()
	}
	if c.OriginID == "" {
		c.OriginID = uuid.NewString()
	}

	header := map[string]string{
		"alg": "ES256",
		"ppt": "shaken",
		"typ": "passport",
		"x5u": s.x5u,
	}
	payload := passportPayload{
		Attest: string(c.Attestation),
		Dest:   destClaim{TN: c.Destinations},
		IAT:    c.IssuedAt.Unix(),
		Orig:   origClaim{TN: c.Origin},
		OrigID: c.OriginID,
	}

	headerB, err := encodeSegment(header)
	if err != nil {
		return "", err
	}
	payloadB, err := encodeSegment(payload)
	if err != nil {
		return "", err
	}
	signingInput := headerB + "." + payloadB

	sig, err := s.signES256([]byte(signingInput))
	if err != nil {
		return "", err
	}
	jws := signingInput + "." + sig

	// SIP Identity header value:
	//   <jws>;info=<x5u>;alg=ES256;ppt=shaken
	return fmt.Sprintf("%s;info=<%s>;alg=ES256;ppt=shaken", jws, s.x5u), nil
}

// ChooseAttestation picks A/B/C based on what we know about the call.
// Most outbound on the platform is A — we own the number + we
// authenticated the customer that requested the call. Forwarding flows
// (where the platform brokers a call from a third-party SIP trunk)
// drop to B; legacy gateway pass-through is C.
func ChooseAttestation(weOwnNumber, tenantAuthenticated bool) Attestation {
	switch {
	case weOwnNumber && tenantAuthenticated:
		return AttestationA
	case tenantAuthenticated:
		return AttestationB
	default:
		return AttestationC
	}
}

// ---------- Internals ------------------------------------------------------

type passportPayload struct {
	Attest string    `json:"attest"`
	Dest   destClaim `json:"dest"`
	IAT    int64     `json:"iat"`
	Orig   origClaim `json:"orig"`
	OrigID string    `json:"origid"`
}

type destClaim struct {
	TN []string `json:"tn"`
}

type origClaim struct {
	TN string `json:"tn"`
}

func encodeSegment(v any) (string, error) {
	b, err := json.Marshal(v)
	if err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

// signES256 returns the JWS-compact ES256 signature for `signingInput`.
// ES256 = ECDSA over P-256 with SHA-256, with the (R, S) integers
// concatenated as fixed-width 32-byte big-endian, base64url-encoded.
func (s *Signer) signES256(signingInput []byte) (string, error) {
	digest := sha256.Sum256(signingInput)
	r, sBig, err := ecdsa.Sign(rand.Reader, s.privateKey, digest[:])
	if err != nil {
		return "", err
	}
	curveBits := s.privateKey.Curve.Params().BitSize
	keyBytes := (curveBits + 7) / 8
	rBytes := r.Bytes()
	sBytes := sBig.Bytes()
	out := make([]byte, 2*keyBytes)
	copy(out[keyBytes-len(rBytes):], rBytes)
	copy(out[2*keyBytes-len(sBytes):], sBytes)
	return base64.RawURLEncoding.EncodeToString(out), nil
}

// Verify is a small helper used by tests + the inbound-receiver when
// we accept a third-party PASSporT. We don't verify the cert chain
// here — that's a separate CertResolver responsibility — only the
// signature against a provided pubkey.
func Verify(identityHeader string, pub *ecdsa.PublicKey) error {
	semi := strings.Index(identityHeader, ";")
	if semi < 0 {
		return errors.New("stirshaken: identity header missing parameters")
	}
	jws := identityHeader[:semi]
	parts := strings.Split(jws, ".")
	if len(parts) != 3 {
		return errors.New("stirshaken: jws not in compact form")
	}
	signingInput := []byte(parts[0] + "." + parts[1])
	sig, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		return fmt.Errorf("stirshaken: signature not base64url: %w", err)
	}
	if len(sig) != 64 {
		return fmt.Errorf("stirshaken: ES256 signature must be 64 bytes, got %d", len(sig))
	}
	digest := sha256.Sum256(signingInput)
	r := new(big.Int).SetBytes(sig[:32])
	sBig := new(big.Int).SetBytes(sig[32:])
	if !ecdsa.Verify(pub, digest[:], r, sBig) {
		return errors.New("stirshaken: signature did not verify")
	}
	return nil
}
