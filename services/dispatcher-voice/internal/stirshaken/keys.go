// Tenant key resolution for STIR/SHAKEN.
//
// The voice dispatcher signs with a per-tenant ECDSA P-256 key whose
// public certificate chain is registered with the STI-PA (the policy
// authority) and reachable at a stable HTTPS URL. We keep the private
// key wrapped under the tenant DEK (envelope encryption) and unwrap on
// hot path; the unwrap is cheap and the alternative — keeping an in-
// process plaintext key — is a much bigger blast radius if the pod is
// compromised.

package stirshaken

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"fmt"
	"sync"
	"time"
)

// KeyStore is a small interface around tenant cert + private key
// retrieval. The dispatcher injects a concrete impl backed by Postgres
// + the tenant DEK; tests inject an in-memory fake.
type KeyStore interface {
	// PrivateKey returns the tenant's STIR/SHAKEN signing key.
	PrivateKey(ctx context.Context, tenantID string) (*ecdsa.PrivateKey, string, string, error)
}

// Cache wraps a KeyStore with a short TTL so hot-path calls don't
// re-decrypt the DEK every time. 60s is comfortably shorter than any
// rotation cadence.
type Cache struct {
	inner KeyStore
	ttl   time.Duration
	mu    sync.RWMutex
	rows  map[string]cacheRow
}

type cacheRow struct {
	key       *ecdsa.PrivateKey
	x5u       string
	kid       string
	expiresAt time.Time
}

func NewCache(inner KeyStore, ttl time.Duration) *Cache {
	if ttl == 0 {
		ttl = 60 * time.Second
	}
	return &Cache{inner: inner, ttl: ttl, rows: make(map[string]cacheRow)}
}

func (c *Cache) PrivateKey(ctx context.Context, tenantID string) (*ecdsa.PrivateKey, string, string, error) {
	c.mu.RLock()
	row, ok := c.rows[tenantID]
	c.mu.RUnlock()
	if ok && time.Now().Before(row.expiresAt) {
		return row.key, row.x5u, row.kid, nil
	}
	key, x5u, kid, err := c.inner.PrivateKey(ctx, tenantID)
	if err != nil {
		return nil, "", "", err
	}
	c.mu.Lock()
	c.rows[tenantID] = cacheRow{key: key, x5u: x5u, kid: kid, expiresAt: time.Now().Add(c.ttl)}
	c.mu.Unlock()
	return key, x5u, kid, nil
}

// ParsePrivateKeyPEM is used by both the production KeyStore impl + the
// CLI tool that signs offline test PASSporTs.
func ParsePrivateKeyPEM(pemBytes []byte) (*ecdsa.PrivateKey, error) {
	block, _ := pem.Decode(pemBytes)
	if block == nil {
		return nil, errors.New("stirshaken: no PEM data in tenant key")
	}
	switch block.Type {
	case "EC PRIVATE KEY":
		return x509.ParseECPrivateKey(block.Bytes)
	case "PRIVATE KEY":
		any, err := x509.ParsePKCS8PrivateKey(block.Bytes)
		if err != nil {
			return nil, fmt.Errorf("stirshaken: pkcs8 parse: %w", err)
		}
		ec, ok := any.(*ecdsa.PrivateKey)
		if !ok {
			return nil, errors.New("stirshaken: pkcs8 key is not ECDSA")
		}
		if ec.Curve != elliptic.P256() {
			return nil, errors.New("stirshaken: tenant key must be on P-256 curve")
		}
		return ec, nil
	default:
		return nil, fmt.Errorf("stirshaken: unsupported PEM block %q", block.Type)
	}
}
