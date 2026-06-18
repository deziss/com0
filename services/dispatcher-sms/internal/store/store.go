// Package store wraps the Postgres queries the SMS dispatcher needs.
//
// Mirrors dispatcher-email/internal/store. We keep one store package per
// dispatcher (rather than sharing a single one) because the channel-specific
// queries diverge — SMS must consult per-sender token buckets in Redis,
// WhatsApp checks the 24h freeform window, push fans out per device. The
// schema reads + writes shared here are the channel-agnostic core.
package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5/pgxpool"
)

type Store struct {
	pool *pgxpool.Pool
}

func New(ctx context.Context, dsn string) (*Store, error) {
	cfg, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		return nil, err
	}
	cfg.MaxConns = 20
	cfg.MinConns = 2
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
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

func (s *Store) Pool() *pgxpool.Pool { return s.pool }

type Message struct {
	ID             string
	TenantID       string
	ProjectID      string
	Channel        string
	Status         string
	ToIdentifier   string
	FromIdentifier string
	PayloadJSON    json.RawMessage
	RenderedJSON   json.RawMessage
	AttemptCount   int
}

func (s *Store) LoadMessage(ctx context.Context, id string) (*Message, error) {
	const q = `
		UPDATE messages
		SET    status = 'DISPATCHING', updated_at = NOW(), attempt_count = attempt_count + 1
		WHERE  id = $1 AND status IN ('QUEUED', 'SCHEDULED')
		RETURNING id, tenant_id, project_id, channel, status,
		          coalesce(to_identifier, ''), coalesce(from_identifier, ''),
		          payload_json, coalesce(rendered_json, '{}'::jsonb), attempt_count
	`
	row := s.pool.QueryRow(ctx, q, id)
	var m Message
	if err := row.Scan(&m.ID, &m.TenantID, &m.ProjectID, &m.Channel, &m.Status,
		&m.ToIdentifier, &m.FromIdentifier,
		&m.PayloadJSON, &m.RenderedJSON, &m.AttemptCount); err != nil {
		var noRows interface{ Error() string }
		if errors.As(err, &noRows) && noRows.Error() == "no rows in result set" {
			return nil, nil
		}
		return nil, err
	}
	return &m, nil
}

type ProviderConfig struct {
	Provider          string
	Priority          int
	CredentialsCipher []byte
	CredentialsIV     []byte
	CredentialsKID    string
	ConfigJSON        json.RawMessage
	HealthState       string
}

func (s *Store) ListProviders(ctx context.Context, projectID, channel string) ([]ProviderConfig, error) {
	const q = `
		SELECT p.provider, p.priority,
		       p.credentials_cipher, p.credentials_iv, p.credentials_kid,
		       coalesce(p.config_json, '{}'::jsonb), p.health_state
		FROM   project_channel_providers p
		JOIN   project_channels c ON c.id = p.project_channel_id
		WHERE  c.project_id = $1 AND c.channel = $2 AND p.enabled = TRUE
		ORDER  BY p.priority ASC
	`
	rows, err := s.pool.Query(ctx, q, projectID, channel)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []ProviderConfig
	for rows.Next() {
		var pc ProviderConfig
		if err := rows.Scan(&pc.Provider, &pc.Priority,
			&pc.CredentialsCipher, &pc.CredentialsIV, &pc.CredentialsKID,
			&pc.ConfigJSON, &pc.HealthState); err != nil {
			return nil, err
		}
		out = append(out, pc)
	}
	return out, rows.Err()
}

func (s *Store) MarkSent(ctx context.Context, id, provider, providerMsgID string, costMicros int64) error {
	const q = `
		UPDATE messages
		SET    status = 'SENT_TO_PROVIDER',
		       provider_kind = upper($2), provider_message_id = $3,
		       sent_at = NOW(), updated_at = NOW(),
		       cost_micros_usd = COALESCE($4, cost_micros_usd)
		WHERE  id = $1
	`
	var costPtr any = nil
	if costMicros > 0 {
		costPtr = costMicros
	}
	_, err := s.pool.Exec(ctx, q, id, provider, providerMsgID, costPtr)
	return err
}

func (s *Store) MarkFailed(ctx context.Context, id, code, message string) error {
	const q = `
		UPDATE messages
		SET    status = 'FAILED', failed_at = NOW(),
		       failure_code = $2, failure_message = $3, updated_at = NOW()
		WHERE  id = $1
	`
	_, err := s.pool.Exec(ctx, q, id, code, message)
	return err
}

func (s *Store) AppendEvent(ctx context.Context, messageID, kind, source string, details map[string]any) error {
	buf, _ := json.Marshal(details)
	const q = `
		INSERT INTO message_events (message_id, kind, occurred_at, source, details_json)
		VALUES ($1, $2, NOW(), $3, $4)
	`
	_, err := s.pool.Exec(ctx, q, messageID, kind, source, buf)
	return err
}
