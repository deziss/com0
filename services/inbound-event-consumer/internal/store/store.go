// Package store — Postgres queries for inbound-event-consumer.
//
// Two write paths:
//
//   1. Delivery receipts: find the outbound Message via providerMessageId
//      (or our own messageId echoed back), update its status, append a
//      MessageEvent.
//
//   2. Inbound messages: insert a new Message row with direction=INBOUND,
//      attaching/creating the parent Conversation by (project, contact,
//      primaryChannel).
package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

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

// Pool exposes the underlying pool for callers (e.g. the handler) that need
// a one-off query without going through a typed method on this store.
func (s *Store) Pool() *pgxpool.Pool { return s.pool }

// FindOutboundByProviderID looks up the outbound Message row a delivery
// receipt belongs to. Provider message ids are unique-ish per provider but we
// don't enforce a unique index — we filter by (provider_message_id, channel).
func (s *Store) FindOutboundByProviderID(ctx context.Context, providerMessageID, channel string) (id, tenantID, projectID string, err error) {
	const q = `
		SELECT id, tenant_id, project_id
		FROM   messages
		WHERE  direction = 'OUTBOUND'
		  AND  provider_message_id = $1
		  AND  channel = $2
		ORDER  BY created_at DESC
		LIMIT  1
	`
	row := s.pool.QueryRow(ctx, q, providerMessageID, channel)
	if err = row.Scan(&id, &tenantID, &projectID); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return "", "", "", nil
		}
		return "", "", "", err
	}
	return id, tenantID, projectID, nil
}

// ApplyDeliveryReceipt updates the outbound Message status and appends a
// MessageEvent row. `kind` is one of DELIVERED / READ / CLICKED / BOUNCED /
// COMPLAINT / FAILED — caller has already mapped the provider's vocabulary.
func (s *Store) ApplyDeliveryReceipt(
	ctx context.Context,
	messageID, kind string,
	occurredAt time.Time,
	details map[string]any,
) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var statusUpdate string
	switch kind {
	case "DELIVERED":
		statusUpdate = `UPDATE messages SET status = 'DELIVERED', delivered_at = $2, updated_at = NOW() WHERE id = $1 AND status NOT IN ('READ', 'CLICKED', 'CANCELLED')`
	case "READ":
		statusUpdate = `UPDATE messages SET status = 'READ', read_at = $2, updated_at = NOW() WHERE id = $1 AND status != 'CLICKED' AND status != 'CANCELLED'`
	case "CLICKED":
		statusUpdate = `UPDATE messages SET status = 'CLICKED', updated_at = NOW() WHERE id = $1 AND status != 'CANCELLED'`
	case "BOUNCED", "COMPLAINT", "FAILED":
		statusUpdate = `UPDATE messages SET status = 'FAILED', failed_at = $2, updated_at = NOW(), failure_code = $3 WHERE id = $1`
	default:
		// Unknown kind — append the event but don't move the status.
		statusUpdate = ""
	}

	if statusUpdate != "" {
		switch kind {
		case "BOUNCED", "COMPLAINT", "FAILED":
			if _, err := tx.Exec(ctx, statusUpdate, messageID, occurredAt, kind); err != nil {
				return err
			}
		default:
			if _, err := tx.Exec(ctx, statusUpdate, messageID, occurredAt); err != nil {
				return err
			}
		}
	}

	buf, _ := json.Marshal(details)
	if _, err := tx.Exec(ctx, `
		INSERT INTO message_events (message_id, kind, occurred_at, source, details_json)
		VALUES ($1, $2, $3, 'provider', $4)`,
		messageID, kind, occurredAt, buf); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// UpsertInbound inserts the inbound Message and ensures a Conversation
// exists. Returns (messageID, conversationID, contactID).
//
// Contact resolution is best-effort: we look up by (project, channel,
// from-identifier) and create a thin contact record on first inbound. The
// control plane has a richer enrichment pipeline that runs over Kafka.
func (s *Store) UpsertInbound(
	ctx context.Context,
	tenantID, projectID, channel, fromIdentifier, toIdentifier, body, providerMessageID string,
	occurredAt time.Time,
	raw map[string]any,
) (messageID, conversationID, contactID string, err error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return "", "", "", err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	// Resolve or create contact.
	switch channel {
	case "EMAIL":
		err = tx.QueryRow(ctx, `
			SELECT id FROM contacts
			WHERE project_id = $1 AND email = $2 AND deleted_at IS NULL
			LIMIT 1`, projectID, fromIdentifier).Scan(&contactID)
	case "SMS", "VOICE":
		err = tx.QueryRow(ctx, `
			SELECT id FROM contacts
			WHERE project_id = $1 AND phone_e164 = $2 AND deleted_at IS NULL
			LIMIT 1`, projectID, fromIdentifier).Scan(&contactID)
	case "WHATSAPP":
		err = tx.QueryRow(ctx, `
			SELECT id FROM contacts
			WHERE project_id = $1 AND whatsapp_e164 = $2 AND deleted_at IS NULL
			LIMIT 1`, projectID, fromIdentifier).Scan(&contactID)
	default:
		err = pgx.ErrNoRows
	}
	if errors.Is(err, pgx.ErrNoRows) {
		err = tx.QueryRow(ctx, `
			INSERT INTO contacts (tenant_id, project_id, email, phone_e164, whatsapp_e164)
			VALUES ($1, $2,
			        CASE WHEN $3 = 'EMAIL'    THEN $4 ELSE NULL END,
			        CASE WHEN $3 IN ('SMS','VOICE') THEN $4 ELSE NULL END,
			        CASE WHEN $3 = 'WHATSAPP' THEN $4 ELSE NULL END)
			RETURNING id`, tenantID, projectID, channel, fromIdentifier).Scan(&contactID)
	}
	if err != nil {
		return "", "", "", err
	}

	// Resolve or create conversation.
	err = tx.QueryRow(ctx, `
		SELECT id FROM conversations
		WHERE  project_id = $1 AND contact_id = $2 AND primary_channel = $3
		ORDER  BY updated_at DESC LIMIT 1`,
		projectID, contactID, channel).Scan(&conversationID)
	if errors.Is(err, pgx.ErrNoRows) {
		err = tx.QueryRow(ctx, `
			INSERT INTO conversations (tenant_id, project_id, contact_id, primary_channel, state)
			VALUES ($1, $2, $3, $4, 'OPEN')
			RETURNING id`, tenantID, projectID, contactID, channel).Scan(&conversationID)
	}
	if err != nil {
		return "", "", "", err
	}

	rawJSON, _ := json.Marshal(raw)
	err = tx.QueryRow(ctx, `
		INSERT INTO messages
		    (tenant_id, project_id, conversation_id, contact_id, channel, direction, status,
		     provider_message_id, payload_json, to_identifier, from_identifier, body_length)
		VALUES ($1, $2, $3, $4, $5, 'INBOUND', 'RECEIVED', $6, $7, $8, $9, char_length($10))
		RETURNING id`,
		tenantID, projectID, conversationID, contactID, channel,
		providerMessageID, rawJSON, toIdentifier, fromIdentifier, body,
	).Scan(&messageID)
	if err != nil {
		return "", "", "", err
	}

	if _, err := tx.Exec(ctx, `
		UPDATE conversations
		SET    state = 'OPEN', updated_at = NOW(),
		       participating_channels = (
		         SELECT array_agg(DISTINCT c) FROM unnest(array_append(participating_channels, $2::"ChannelKind")) c
		       )
		WHERE  id = $1`, conversationID, channel); err != nil {
		return "", "", "", err
	}

	if _, err := tx.Exec(ctx, `
		INSERT INTO message_events (message_id, kind, occurred_at, source, details_json)
		VALUES ($1, 'CREATED', $2, 'inbound', $3)`,
		messageID, occurredAt, rawJSON); err != nil {
		return "", "", "", err
	}

	if err := tx.Commit(ctx); err != nil {
		return "", "", "", err
	}
	return messageID, conversationID, contactID, nil
}
