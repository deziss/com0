// Package adapter — Web Push (VAPID) adapter.
//
// Web Push encrypts the notification body with the subscriber's public key
// (RFC 8291) and authenticates the request with a VAPID JWT (RFC 8292).
// The subscriber's push subscription has three fields:
//   - endpoint  : push server URL (Chrome: fcm.googleapis.com/…, Firefox: autopush…)
//   - p256dh    : subscriber's ECDH public key (base64url)
//   - auth      : 16-byte random auth secret (base64url)
//
// Encryption uses stdlib crypto (ecdh, ecdsa, aes, sha256) plus
// golang.org/x/crypto/hkdf for the RFC 5869 key schedule (stdlib crypto/hkdf
// requires Go 1.24; this module targets 1.23).
package adapter

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"golang.org/x/crypto/hkdf"
)

type WebPushAdapter struct {
	vapidPrivateKeyPEM string // PEM-encoded EC P-256 private key
	vapidPublicKeyB64  string // uncompressed P-256 public key, base64url-raw
	subject            string // mailto: or https: contact for VAPID JWT
	vapidPrivKey       *ecdsa.PrivateKey
	http               *http.Client
}

// NewWebPush creates a VAPID-capable Web Push adapter.
//
//   - vapidPrivateKeyPEM: EC P-256 private key in PKCS#8 PEM format
//     (generate once with openssl ecparam -name prime256v1 -genkey | openssl pkcs8 -topk8 -nocrypt)
//   - vapidPublicKeyB64: the corresponding uncompressed public key, base64url-encoded (no padding)
//   - subject: "mailto:admin@example.com" — included in VAPID JWT
func NewWebPush(vapidPrivateKeyPEM, vapidPublicKeyB64, subject string) (*WebPushAdapter, error) {
	privKey, err := parseECPrivKey(vapidPrivateKeyPEM)
	if err != nil {
		return nil, fmt.Errorf("webpush: parse VAPID key: %w", err)
	}
	return &WebPushAdapter{
		vapidPrivateKeyPEM: vapidPrivateKeyPEM,
		vapidPublicKeyB64:  vapidPublicKeyB64,
		subject:            subject,
		vapidPrivKey:       privKey,
		http:               &http.Client{Timeout: 30 * time.Second},
	}, nil
}

func (a *WebPushAdapter) Name() string        { return "webpush" }
func (a *WebPushAdapter) Platforms() []string { return []string{"WEB"} }
func (a *WebPushAdapter) IsTransient(err error) bool {
	return err != nil && !errors.Is(err, ErrPermanent) && !errors.Is(err, ErrTokenInvalid)
}

// WebPushSubscription is extracted from PushMessage.Token (JSON-encoded).
type WebPushSubscription struct {
	Endpoint string `json:"endpoint"`
	P256DH   string `json:"p256dh"` // base64url subscriber public key
	Auth     string `json:"auth"`   // base64url 16-byte auth secret
}

func (a *WebPushAdapter) Send(ctx context.Context, m *PushMessage) (*SendResult, error) {
	var sub WebPushSubscription
	if err := json.Unmarshal([]byte(m.Token), &sub); err != nil {
		return nil, fmt.Errorf("%w: webpush: invalid subscription JSON: %v", ErrTokenInvalid, err)
	}

	payload, err := json.Marshal(map[string]any{
		"title": m.Title,
		"body":  m.Body,
		"icon":  m.ImageURL,
		"data":  m.Data,
	})
	if err != nil {
		return nil, err
	}

	encrypted, err := encryptWebPush(payload, sub.P256DH, sub.Auth)
	if err != nil {
		return nil, fmt.Errorf("webpush: encrypt: %w", err)
	}

	vapidHeader, err := a.buildVAPIDHeader(sub.Endpoint)
	if err != nil {
		return nil, fmt.Errorf("webpush: VAPID: %w", err)
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, sub.Endpoint, bytes.NewReader(encrypted))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/octet-stream")
	req.Header.Set("Content-Encoding", "aes128gcm")
	req.Header.Set("TTL", "86400")
	req.Header.Set("Authorization", vapidHeader)

	resp, err := a.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)

	if resp.StatusCode == 404 || resp.StatusCode == 410 {
		return &SendResult{TokenInvalid: true}, fmt.Errorf("%w: push endpoint gone (%d)", ErrTokenInvalid, resp.StatusCode)
	}
	if resp.StatusCode >= 400 {
		if resp.StatusCode < 500 {
			return nil, fmt.Errorf("%w: webpush %d: %s", ErrPermanent, resp.StatusCode, string(body))
		}
		return nil, fmt.Errorf("webpush %d: %s", resp.StatusCode, string(body))
	}
	locHeader := resp.Header.Get("Location")
	return &SendResult{ProviderMessageID: locHeader, StatusCode: resp.StatusCode}, nil
}

// ---------- VAPID JWT -------------------------------------------------------

func (a *WebPushAdapter) buildVAPIDHeader(endpoint string) (string, error) {
	// Audience = push service origin (scheme + host).
	aud := audienceFromEndpoint(endpoint)
	now := time.Now().Unix()
	header := base64RawURL(mustJSON(map[string]string{"typ": "JWT", "alg": "ES256"}))
	claims := base64RawURL(mustJSON(map[string]any{
		"aud": aud,
		"exp": now + 43200, // 12 h
		"sub": a.subject,
	}))
	sigInput := header + "." + claims
	sig, err := signES256(a.vapidPrivKey, []byte(sigInput))
	if err != nil {
		return "", err
	}
	token := sigInput + "." + base64RawURL(sig)
	return fmt.Sprintf(`vapid t=%s,k=%s`, token, a.vapidPublicKeyB64), nil
}

func audienceFromEndpoint(endpoint string) string {
	// Keep only scheme + host.
	for _, scheme := range []string{"https://", "http://"} {
		if strings.HasPrefix(endpoint, scheme) {
			rest := endpoint[len(scheme):]
			if slash := strings.Index(rest, "/"); slash != -1 {
				return scheme + rest[:slash]
			}
			return scheme + rest
		}
	}
	return endpoint
}

func signES256(key *ecdsa.PrivateKey, data []byte) ([]byte, error) {
	h := sha256.Sum256(data)
	r, s, err := ecdsa.Sign(rand.Reader, key, h[:])
	if err != nil {
		return nil, err
	}
	// IEEE P1363 format (R ‖ S, each 32 bytes big-endian) — required by JWA.
	rb := r.Bytes()
	sb := s.Bytes()
	out := make([]byte, 64)
	copy(out[32-len(rb):32], rb)
	copy(out[64-len(sb):64], sb)
	return out, nil
}

// ---------- Payload encryption (aes128gcm, RFC 8291) -----------------------

func encryptWebPush(plaintext []byte, p256dhB64, authB64 string) ([]byte, error) {
	subPub, err := decodeB64URL(p256dhB64)
	if err != nil {
		return nil, fmt.Errorf("p256dh: %w", err)
	}
	authSecret, err := decodeB64URL(authB64)
	if err != nil {
		return nil, fmt.Errorf("auth: %w", err)
	}

	curve := ecdh.P256()
	senderKey, err := curve.GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	senderPubBytes := senderKey.PublicKey().Bytes()

	subPubKey, err := curve.NewPublicKey(subPub)
	if err != nil {
		return nil, fmt.Errorf("parse subscriber p256dh: %w", err)
	}
	shared, err := senderKey.ECDH(subPubKey)
	if err != nil {
		return nil, err
	}

	salt := make([]byte, 16)
	if _, err := rand.Read(salt); err != nil {
		return nil, err
	}

	// HKDF-SHA-256 key derivation (RFC 8291 §3.3).
	//   IKM   = HKDF(salt=auth_secret, ikm=ecdh_secret,
	//                info="WebPush: info\x00" || ua_public || as_public, L=32)
	//   CEK   = HKDF(salt=salt, ikm=IKM, info="Content-Encoding: aes128gcm\x00", L=16)
	//   NONCE = HKDF(salt=salt, ikm=IKM, info="Content-Encoding: nonce\x00",    L=12)
	keyInfo := make([]byte, 0, 14+len(subPub)+len(senderPubBytes))
	keyInfo = append(keyInfo, []byte("WebPush: info\x00")...)
	keyInfo = append(keyInfo, subPub...)
	keyInfo = append(keyInfo, senderPubBytes...)

	ikm, err := hkdfDerive(authSecret, shared, keyInfo, 32)
	if err != nil {
		return nil, err
	}
	contentEncKey, err := hkdfDerive(salt, ikm, []byte("Content-Encoding: aes128gcm\x00"), 16)
	if err != nil {
		return nil, err
	}
	nonce, err := hkdfDerive(salt, ikm, []byte("Content-Encoding: nonce\x00"), 12)
	if err != nil {
		return nil, err
	}

	block, err := aes.NewCipher(contentEncKey)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	padded := append(plaintext, 0x02)
	ciphertext := gcm.Seal(nil, nonce, padded, nil)

	// aes128gcm content-coding header (RFC 8188 §2.1).
	rs := uint32(len(padded) + 16 + 1)
	header := make([]byte, 21+len(senderPubBytes))
	copy(header[:16], salt)
	header[16] = byte(rs >> 24)
	header[17] = byte(rs >> 16)
	header[18] = byte(rs >> 8)
	header[19] = byte(rs)
	header[20] = byte(len(senderPubBytes))
	copy(header[21:], senderPubBytes)

	return append(header, ciphertext...), nil
}

// ---------- HKDF (RFC 5869) -------------------------------------------------

// hkdfDerive runs HKDF-SHA-256 extract-and-expand and returns `length` bytes.
func hkdfDerive(salt, ikm, info []byte, length int) ([]byte, error) {
	r := hkdf.New(sha256.New, ikm, salt, info)
	out := make([]byte, length)
	if _, err := io.ReadFull(r, out); err != nil {
		return nil, err
	}
	return out, nil
}

func decodeB64URL(s string) ([]byte, error) {
	return base64.RawURLEncoding.DecodeString(s)
}

func base64RawURL(b []byte) string {
	return base64.RawURLEncoding.EncodeToString(b)
}

func mustJSON(v any) []byte {
	b, _ := json.Marshal(v)
	return b
}

func parseECPrivKey(pemText string) (*ecdsa.PrivateKey, error) {
	block, _ := pem.Decode([]byte(strings.TrimSpace(pemText)))
	if block == nil {
		return nil, errors.New("no PEM block found")
	}

	// PKCS#8 is the documented input format; fall back to SEC1 ("EC PRIVATE KEY")
	// so keys straight out of `openssl ecparam -genkey` also work.
	if key, err := x509.ParsePKCS8PrivateKey(block.Bytes); err == nil {
		ec, ok := key.(*ecdsa.PrivateKey)
		if !ok {
			return nil, fmt.Errorf("expected an EC private key, got %T", key)
		}
		return ec, nil
	}
	ec, err := x509.ParseECPrivateKey(block.Bytes)
	if err != nil {
		return nil, fmt.Errorf("parse EC private key: %w", err)
	}
	if ec.Curve != elliptic.P256() {
		return nil, fmt.Errorf("VAPID requires P-256, got %s", ec.Curve.Params().Name)
	}
	return ec, nil
}
