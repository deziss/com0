// Package store wraps the Postgres queries for draining webhook_deliveries.
package store

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

type Store struct {
	pool *pgxpool.Pool
}

func New(ctx context.Context, dsn string) (*Store, error) {
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		return nil, err
	}
	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		return nil, fmt.Errorf("pg ping: %w", err)
	}
	return &Store{pool: pool}, nil
}

func (s *Store) Close() { s.pool.Close() }

// Delivery is the row + the parent webhook config we need to send.
type Delivery struct {
	ID            string
	WebhookID     string
	Topic         string
	PayloadJSON   json.RawMessage
	Attempts      int
	URL           string
	SigningSecret string
	Format        string
	HeadersJSON   json.RawMessage
	MaxAttempts   int
}

// Claim atomically grabs up to `limit` PENDING rows whose nextAttemptAt has
// passed. SKIP LOCKED lets multiple pods drain without coordinating.
func (s *Store) Claim(ctx context.Context, limit int) ([]Delivery, error) {
	const q = `
		WITH claimed AS (
			SELECT d.id
			FROM   webhook_deliveries d
			JOIN   webhooks w ON w.id = d.webhook_id
			WHERE  d.status = 'PENDING'
			  AND  (d.next_attempt_at IS NULL OR d.next_attempt_at <= NOW())
			  AND  w.enabled = TRUE
			  AND  (w.circuit_open_until IS NULL OR w.circuit_open_until <= NOW())
			ORDER BY d.created_at
			LIMIT $1
			FOR UPDATE OF d SKIP LOCKED
		)
		UPDATE webhook_deliveries d
		SET    status = 'IN_FLIGHT', updated_at = NOW(), attempts = d.attempts + 1
		FROM   claimed
		JOIN   webhooks w ON w.id = d.webhook_id
		WHERE  d.id = claimed.id
		RETURNING d.id, d.webhook_id, d.topic, d.payload_json, d.attempts,
		          w.url, w.signing_secret, w.format, coalesce(w.headers_json, '{}'::jsonb),
		          12   -- TODO: read max_attempts from retry_policy_json
	`
	rows, err := s.pool.Query(ctx, q, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Delivery
	for rows.Next() {
		var d Delivery
		if err := rows.Scan(&d.ID, &d.WebhookID, &d.Topic, &d.PayloadJSON, &d.Attempts,
			&d.URL, &d.SigningSecret, &d.Format, &d.HeadersJSON, &d.MaxAttempts); err != nil {
			return nil, err
		}
		out = append(out, d)
	}
	return out, rows.Err()
}

func (s *Store) MarkSuccess(ctx context.Context, id string, status int, ms int) error {
	const q = `
		UPDATE webhook_deliveries
		SET    status = 'SUCCESS', last_status_code = $2, last_response_ms = $3,
		       succeeded_at = NOW(), updated_at = NOW()
		WHERE  id = $1
	`
	_, err := s.pool.Exec(ctx, q, id, status, ms)
	if err != nil {
		return err
	}
	// Reset the parent webhook's failure counter on a clean delivery.
	_, _ = s.pool.Exec(ctx, `
		UPDATE webhooks
		SET    consecutive_fails = 0, circuit_open_until = NULL, last_delivery_at = NOW()
		WHERE  id = (SELECT webhook_id FROM webhook_deliveries WHERE id = $1)`, id)
	return nil
}

// MarkFailure schedules the next attempt or dead-letters once max attempts
// is exhausted. Also bumps the parent webhook's consecutive_fails counter
// and opens the circuit when it crosses 10.
func (s *Store) MarkFailure(
	ctx context.Context,
	id string,
	statusCode int,
	ms int,
	body string,
	maxAttempts int,
	delay time.Duration,
) error {
	const q = `
		UPDATE webhook_deliveries
		SET    status = CASE WHEN attempts >= $2 THEN 'DEAD_LETTER'::"WebhookDeliveryStatus" ELSE 'PENDING'::"WebhookDeliveryStatus" END,
		       last_status_code = $3, last_response_ms = $4, last_response_body = $5,
		       next_attempt_at = NOW() + ($6 * INTERVAL '1 ms'),
		       updated_at = NOW()
		WHERE  id = $1
	`
	if _, err := s.pool.Exec(ctx, q, id, maxAttempts, statusCode, ms, body, delay.Milliseconds()); err != nil {
		return err
	}
	// Track failure on the parent webhook + open circuit at 10 consecutive
	// failures for 5 minutes (production tunes via retry_policy_json).
	_, _ = s.pool.Exec(ctx, `
		UPDATE webhooks
		SET    consecutive_fails = consecutive_fails + 1,
		       circuit_open_until = CASE
		         WHEN consecutive_fails + 1 >= 10 THEN NOW() + INTERVAL '5 minutes'
		         ELSE circuit_open_until
		       END
		WHERE  id = (SELECT webhook_id FROM webhook_deliveries WHERE id = $1)`, id)
	return nil
}
