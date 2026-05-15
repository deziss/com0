package stirshaken

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"strings"
	"testing"
	"time"
)

func TestSignAndVerifyRoundTrip(t *testing.T) {
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	signer := NewSigner(priv, "https://certs.com0.dev/abc.pem", "abc")
	header, err := signer.Sign(CallContext{
		Origin:       "+15555550100",
		Destinations: []string{"+15555550123"},
		Attestation:  AttestationA,
		IssuedAt:     time.Unix(1714745234, 0).UTC(),
		OriginID:     "static-origid-for-test",
	})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(header, ";ppt=shaken") {
		t.Fatalf("header missing ;ppt=shaken: %s", header)
	}
	if err := Verify(header, &priv.PublicKey); err != nil {
		t.Fatalf("verify: %v", err)
	}
}

func TestRejectsTamperedHeader(t *testing.T) {
	priv, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	signer := NewSigner(priv, "https://certs/x.pem", "x")
	header, err := signer.Sign(CallContext{
		Origin:       "+15555550100",
		Destinations: []string{"+15555550123"},
		Attestation:  AttestationA,
	})
	if err != nil {
		t.Fatal(err)
	}
	// Flip a bit in the JWS payload.
	idx := strings.Index(header, ".")
	tampered := header[:idx+5] + "X" + header[idx+6:]
	if err := Verify(tampered, &priv.PublicKey); err == nil {
		t.Fatal("expected tampered header to fail verification")
	}
}

func TestChooseAttestation(t *testing.T) {
	cases := []struct {
		ours bool
		auth bool
		want Attestation
	}{
		{true, true, AttestationA},
		{false, true, AttestationB},
		{false, false, AttestationC},
		{true, false, AttestationC},
	}
	for _, c := range cases {
		got := ChooseAttestation(c.ours, c.auth)
		if got != c.want {
			t.Fatalf("ChooseAttestation(%v,%v): want %s got %s", c.ours, c.auth, c.want, got)
		}
	}
}
