// Package store — Postgres queries for push fan-out.
//
// Push is the only channel where one logical Message becomes N physical
// sends — one per device token registered to the contact (or, for
// "to: <token>" sends, exactly one). The store exposes the device-resolution
// query plus a per-device invalidation method called when providers report
// a token as bad.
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
	ID            string
	TenantID      string
	ProjectID     string
	Channel       string
	Status        string
	ToIdentifier  string
	ContactID     string
	PayloadJSON   json.RawMessage
	RenderedJSON  json.RawMessage
	AttemptCount  int
}

func (s *Store) LoadMessage(ctx context.Context, id string) (*Message, error) {
	const q = `
		UPDATE messages
		SET    status = 'DISPATCHING', updated_at = NOW(), attempt_count = attempt_count + 1
		WHERE  id = $1 AND status IN ('QUEUED', 'SCHEDULED')
		RETURNING id, tenant_id, project_id, channel, status,
		          coalesce(to_identifier, ''), coalesce(contact_id::text, ''),
		          payload_json, coalesce(rendered_json, '{}'::jsonb), attempt_count
	`
	var m Message
	err := s.pool.QueryRow(ctx, q, id).Scan(
		&m.ID, &m.TenantID, &m.ProjectID, &m.Channel, &m.Status,
		&m.ToIdentifier, &m.ContactID,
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

// Device represents one registered device token for a contact.
type Device struct {
	ID       string
	Platform string // IOS | ANDROID | WEB | HUAWEI
	Token    string
	Locale   string
}

// ResolveDevices returns the live (non-invalid) devices to fan out to.
//
// Resolution order:
//
//   1. If contactId is set, use all of that contact's non-invalid devices.
//   2. Otherwise, treat to_identifier as a raw token and look it up — that
//      lets customers send to a single device without registering a contact.
func (s *Store) ResolveDevices(ctx context.Context, contactID, toIdentifier string) ([]Device, error) {
	var rows pgx.Rows
	var err error
	switch {
	case contactID != "":
		rows, err = s.pool.Query(ctx, `
			SELECT id, platform::text, token, coalesce(locale, '')
			FROM   contact_devices
			WHERE  contact_id = $1 AND invalid_at IS NULL
			ORDER  BY last_seen_at DESC NULLS LAST, created_at DESC`, contactID)
	default:
		rows, err = s.pool.Query(ctx, `
			SELECT id, platform::text, token, coalesce(locale, '')
			FROM   contact_devices
			WHERE  token = $1 AND invalid_at IS NULL
			LIMIT  1`, toIdentifier)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Device
	for rows.Next() {
		var d Device
		if err := rows.Scan(&d.ID, &d.Platform, &d.Token, &d.Locale); err != nil {
			return nil, err
		}
		out = append(out, d)
	}
	return out, rows.Err()
}

// MarkDeviceInvalid sets invalid_at on a device that the provider rejected
// with a token-invalid error so future sends skip it.
func (s *Store) MarkDeviceInvalid(ctx context.Context, deviceID string) error {
	_, err := s.pool.Exec(ctx,
		`UPDATE contact_devices SET invalid_at = NOW(), updated_at = NOW() WHERE id = $1`,
		deviceID)
	return err
}

func (s *Store) MarkSent(ctx context.Context, id string, providerMsgIDs []string) error {
	const q = `
		UPDATE messages
		SET    status = 'SENT_TO_PROVIDER',
		       provider_message_id = $2,
		       sent_at = NOW(), updated_at = NOW()
		WHERE  id = $1
	`
	// We store the first id as a representative on the row; the per-device
	// breakdown lives in message_events.details_json.
	first := ""
	if len(providerMsgIDs) > 0 {
		first = providerMsgIDs[0]
	}
	_, err := s.pool.Exec(ctx, q, id, first)
	return err
}

func (s *Store) MarkFailed(ctx context.Context, id, code, message string) error {
	_, err := s.pool.Exec(ctx,
		`UPDATE messages SET status = 'FAILED', failed_at = NOW(),
		 failure_code = $2, failure_message = $3, updated_at = NOW() WHERE id = $1`,
		id, code, message)
	return err
}

func (s *Store) AppendEvent(ctx context.Context, messageID, kind, source string, details map[string]any) error {
	buf, _ := json.Marshal(details)
	_, err := s.pool.Exec(ctx,
		`INSERT INTO message_events (message_id, kind, occurred_at, source, details_json)
		 VALUES ($1, $2, NOW(), $3, $4)`,
		messageID, kind, source, buf)
	return err
}
