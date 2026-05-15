// Package store — Postgres for the voice dispatcher. Mirrors the patterns
// in dispatcher-email's store, with one extra read: ResolveFlowURL builds
// the public URL Twilio fetches for IVR instructions on call answer.
package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

type Store struct{ pool *pgxpool.Pool }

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
	var m Message
	err := s.pool.QueryRow(ctx, q, id).Scan(
		&m.ID, &m.TenantID, &m.ProjectID, &m.Channel, &m.Status,
		&m.ToIdentifier, &m.FromIdentifier,
		&m.PayloadJSON, &m.RenderedJSON, &m.AttemptCount,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &m, nil
}

type ProviderConfig struct {
	Provider    string
	Priority    int
	HealthState string
}

func (s *Store) ListProviders(ctx context.Context, projectID string) ([]ProviderConfig, error) {
	const q = `
		SELECT p.provider, p.priority, p.health_state
		FROM   project_channel_providers p
		JOIN   project_channels c ON c.id = p.project_channel_id
		WHERE  c.project_id = $1 AND c.channel = 'VOICE' AND p.enabled = TRUE
		ORDER  BY p.priority ASC
	`
	rows, err := s.pool.Query(ctx, q, projectID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []ProviderConfig
	for rows.Next() {
		var pc ProviderConfig
		if err := rows.Scan(&pc.Provider, &pc.Priority, &pc.HealthState); err != nil {
			return nil, err
		}
		out = append(out, pc)
	}
	return out, rows.Err()
}

func (s *Store) MarkSent(ctx context.Context, id, provider, providerCallID string) error {
	const q = `
		UPDATE messages
		SET    status = 'SENT_TO_PROVIDER',
		       provider_kind = upper($2), provider_message_id = $3,
		       sent_at = NOW(), updated_at = NOW()
		WHERE  id = $1
	`
	_, err := s.pool.Exec(ctx, q, id, provider, providerCallID)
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
