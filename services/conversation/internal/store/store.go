// Postgres access for the conversation service.
//
// We touch two tables: `conversations` (one row per thread) and
// `conversation_messages` (junction between conversations and messages
// — recall messages have no `conversation_id` of their own).
//
// All inserts are idempotent on the (tenant, project, channel, contact,
// last_message_at-window) tuple via SELECT-then-INSERT under a per-tuple
// advisory lock. The lock prevents the classic "two webhooks for the
// same contact race-create two threads" bug.

package store

import (
	"context"
	"errors"
	"hash/fnv"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

type Store struct {
	pool *pgxpool.Pool
}

type Conversation struct {
	ID             uuid.UUID
	TenantID       uuid.UUID
	ProjectID      uuid.UUID
	ContactID      *uuid.UUID
	Channel        string
	Status         string
	LastMessageAt  *time.Time
	FirstMessageAt *time.Time
}

func New(ctx context.Context, dsn string) (*Store, error) {
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		return nil, err
	}
	pCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := pool.Ping(pCtx); err != nil {
		pool.Close()
		return nil, err
	}
	return &Store{pool: pool}, nil
}

func (s *Store) Close() { s.pool.Close() }

// FindOrCreateConversation finds an open conversation for (project, channel,
// contact) updated within `resetWindow`, or creates a new one. Held under a
// per-(project,channel,contact) advisory lock so concurrent webhooks
// converge on a single row.
func (s *Store) FindOrCreateConversation(
	ctx context.Context,
	tenantID, projectID uuid.UUID,
	contactID *uuid.UUID,
	channel string,
	externalID string,
	resetWindow time.Duration,
) (*Conversation, bool, error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return nil, false, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	lockKey := advisoryLockKey(projectID, channel, contactID, externalID)
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock($1)`, lockKey); err != nil {
		return nil, false, err
	}

	since := time.Now().Add(-resetWindow)

	// First: anonymous inbounds correlate by external_id (e.g. Meta thread_id).
	if contactID == nil && externalID != "" {
		row := tx.QueryRow(ctx, `
			SELECT id, tenant_id, project_id, contact_id, channel, status,
			       last_message_at, first_message_at
			FROM conversations
			WHERE tenant_id = $1 AND project_id = $2 AND channel = $3
			  AND external_id = $4 AND status != 'ARCHIVED'
			ORDER BY last_message_at DESC NULLS LAST LIMIT 1`,
			tenantID, projectID, channel, externalID)
		c := &Conversation{}
		err := row.Scan(&c.ID, &c.TenantID, &c.ProjectID, &c.ContactID,
			&c.Channel, &c.Status, &c.LastMessageAt, &c.FirstMessageAt)
		if err == nil {
			return c, false, tx.Commit(ctx)
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return nil, false, err
		}
	}

	// Known contact: match by (project, channel, contact, recent).
	if contactID != nil {
		row := tx.QueryRow(ctx, `
			SELECT id, tenant_id, project_id, contact_id, channel, status,
			       last_message_at, first_message_at
			FROM conversations
			WHERE tenant_id = $1 AND project_id = $2 AND channel = $3
			  AND contact_id = $4 AND status != 'ARCHIVED'
			  AND COALESCE(last_message_at, created_at) >= $5
			ORDER BY last_message_at DESC NULLS LAST LIMIT 1`,
			tenantID, projectID, channel, *contactID, since)
		c := &Conversation{}
		err := row.Scan(&c.ID, &c.TenantID, &c.ProjectID, &c.ContactID,
			&c.Channel, &c.Status, &c.LastMessageAt, &c.FirstMessageAt)
		if err == nil {
			return c, false, tx.Commit(ctx)
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return nil, false, err
		}
	}

	// Nothing matched — open a new thread.
	id := uuid.New()
	now := time.Now()
	_, err = tx.Exec(ctx, `
		INSERT INTO conversations
			(id, tenant_id, project_id, contact_id, external_id, channel, status,
			 first_message_at, last_message_at)
		VALUES ($1, $2, $3, $4, $5, $6, 'OPEN', $7, $7)`,
		id, tenantID, projectID, contactID,
		nullIfEmpty(externalID), channel, now)
	if err != nil {
		return nil, false, err
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, false, err
	}
	return &Conversation{
		ID: id, TenantID: tenantID, ProjectID: projectID,
		ContactID: contactID, Channel: channel, Status: "OPEN",
		FirstMessageAt: &now, LastMessageAt: &now,
	}, true, nil
}

// AttachMessage inserts a conversation_messages row binding `messageID` to
// the conversation, and bumps `last_message_at`. Junction insert is
// idempotent on (conversation_id, message_id) so retries don't double-count.
func (s *Store) AttachMessage(
	ctx context.Context,
	conversationID, tenantID, messageID uuid.UUID,
	direction string,
	authorID *uuid.UUID,
	authorType string,
	sentAt time.Time,
) error {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	_, err = tx.Exec(ctx, `
		INSERT INTO conversation_messages
			(conversation_id, tenant_id, message_id, direction, kind,
			 author_id, author_type, sent_at)
		VALUES ($1, $2, $3, $4, 'MESSAGE', $5, $6, $7)
		ON CONFLICT (conversation_id, message_id) DO NOTHING`,
		conversationID, tenantID, messageID, direction,
		authorID, authorType, sentAt)
	if err != nil {
		return err
	}

	// Bump conversation pointers. If this inbound is from the contact and
	// no agent has responded yet, also stamp contact_waiting_since so the
	// SLA timer starts.
	if direction == "INBOUND" {
		_, err = tx.Exec(ctx, `
			UPDATE conversations
			SET last_message_at = GREATEST(COALESCE(last_message_at, $2), $2),
			    contact_waiting_since = COALESCE(contact_waiting_since, $2),
			    updated_at = now()
			WHERE id = $1`,
			conversationID, sentAt)
	} else {
		_, err = tx.Exec(ctx, `
			UPDATE conversations
			SET last_message_at = GREATEST(COALESCE(last_message_at, $2), $2),
			    contact_waiting_since = NULL,
			    updated_at = now()
			WHERE id = $1`,
			conversationID, sentAt)
	}
	if err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// advisoryLockKey hashes the natural key down to a signed bigint Postgres
// can use with pg_advisory_xact_lock. Collisions are harmless — they just
// serialise unrelated work — but rare given the 64-bit space.
func advisoryLockKey(projectID uuid.UUID, channel string, contactID *uuid.UUID, externalID string) int64 {
	h := fnv.New64a()
	_, _ = h.Write(projectID[:])
	_, _ = h.Write([]byte(channel))
	if contactID != nil {
		_, _ = h.Write(contactID[:])
	}
	if externalID != "" {
		_, _ = h.Write([]byte(externalID))
	}
	return int64(h.Sum64() & 0x7fffffffffffffff)
}

func nullIfEmpty(s string) any {
	if s == "" {
		return nil
	}
	return s
}
