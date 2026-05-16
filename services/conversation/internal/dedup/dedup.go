// Redis-backed dedup + idempotency.
//
// Dedup: drop duplicate webhooks by (provider, provider_message_id).
//   SETNX returns false on a second arrival within the TTL — caller skips.
//
// Idempotency: client-supplied Idempotency-Key → cached response.
//   GET on each request; if miss, the caller runs the operation and
//   we Put() the response. TTL matches Stripe's 24h.

package dedup

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/redis/go-redis/v9"
)

type Dedup struct {
	rdb *redis.Client
}

// ErrIdempotencyMiss is returned when no cached response exists.
var ErrIdempotencyMiss = errors.New("idempotency cache miss")

// ErrIdempotencyConflict is returned when the supplied request body
// hash differs from the previously-cached one for the same key — the
// API should 409 rather than silently return a stale response.
var ErrIdempotencyConflict = errors.New("idempotency key was used with a different request body")

func New(ctx context.Context, url string) (*Dedup, error) {
	opts, err := redis.ParseURL(url)
	if err != nil {
		return nil, err
	}
	c := redis.NewClient(opts)
	pCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	if err := c.Ping(pCtx).Err(); err != nil {
		_ = c.Close()
		return nil, err
	}
	return &Dedup{rdb: c}, nil
}

func (d *Dedup) Close() { _ = d.rdb.Close() }

// SeenWebhook returns true if (provider, providerMessageID) was already
// recorded within ttl. First arrival returns false and records the key.
// Empty providerMessageID is treated as "no dedup possible" — we let it
// through. Dedup also keys on `kind` so a SENT event and a DELIVERED
// event for the same provider_message_id don't suppress each other.
func (d *Dedup) SeenWebhook(ctx context.Context, provider, providerMessageID, kind string, ttl time.Duration) (bool, error) {
	if providerMessageID == "" {
		return false, nil
	}
	key := "conv:webhook:" + provider + ":" + providerMessageID + ":" + kind
	ok, err := d.rdb.SetNX(ctx, key, "1", ttl).Result()
	if err != nil {
		return false, err
	}
	return !ok, nil
}

// LookupIdempotency returns a previously-cached response. The request
// body fingerprint is compared — if it differs, ErrIdempotencyConflict
// is returned so the caller can 409.
func (d *Dedup) LookupIdempotency(ctx context.Context, tenantID, key, requestHash string) ([]byte, int, error) {
	if key == "" {
		return nil, 0, ErrIdempotencyMiss
	}
	rk := "conv:idem:" + tenantID + ":" + key
	raw, err := d.rdb.Get(ctx, rk).Bytes()
	if errors.Is(err, redis.Nil) {
		return nil, 0, ErrIdempotencyMiss
	}
	if err != nil {
		return nil, 0, err
	}
	var entry idempEntry
	if err := json.Unmarshal(raw, &entry); err != nil {
		return nil, 0, err
	}
	if entry.RequestHash != requestHash {
		return nil, 0, ErrIdempotencyConflict
	}
	return entry.Body, entry.Status, nil
}

// PutIdempotency caches the response under (tenantID, key) for ttl.
func (d *Dedup) PutIdempotency(ctx context.Context, tenantID, key, requestHash string, status int, body []byte, ttl time.Duration) error {
	if key == "" {
		return nil
	}
	rk := "conv:idem:" + tenantID + ":" + key
	payload, err := json.Marshal(idempEntry{
		RequestHash: requestHash,
		Status:      status,
		Body:        body,
		StoredAt:    time.Now().Unix(),
	})
	if err != nil {
		return err
	}
	return d.rdb.Set(ctx, rk, payload, ttl).Err()
}

type idempEntry struct {
	RequestHash string `json:"h"`
	Status      int    `json:"s"`
	Body        []byte `json:"b"`
	StoredAt    int64  `json:"t"`
}
