// Threader — the policy layer that decides which conversation a
// message belongs to and writes the binding.
//
// The actual finding/locking lives in the store package; the threader
// composes dedup + store + observability and exposes a single entry
// point: `OnMessage(ctx, evt)`. The RabbitMQ consumer and the HTTP API
// both call into this.

package threader

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"go.uber.org/zap"

	"github.com/com0/com0/services/conversation/internal/dedup"
	"github.com/com0/com0/services/conversation/internal/store"
)

// MessageEvent is the canonical shape the inbound-event-consumer publishes
// to `com0.conversation.events`. Mirrors the relevant subset of the
// `messages` row plus correlation IDs the conversation service needs.
type MessageEvent struct {
	TenantID          string    `json:"tenantId"`
	ProjectID         string    `json:"projectId"`
	MessageID         string    `json:"messageId"`
	ContactID         *string   `json:"contactId,omitempty"`
	Channel           string    `json:"channel"`
	Direction         string    `json:"direction"` // INBOUND | OUTBOUND
	Provider          string    `json:"provider,omitempty"`
	ProviderMessageID string    `json:"providerMessageId,omitempty"`
	ExternalThreadID  string    `json:"externalThreadId,omitempty"` // e.g. Meta thread_id
	AuthorID          *string   `json:"authorId,omitempty"`
	AuthorType        string    `json:"authorType,omitempty"` // CONTACT|AGENT|AI|SYSTEM
	OccurredAt        time.Time `json:"occurredAt"`
	Kind              string    `json:"kind"` // SENT|DELIVERED|READ|...
}

type Threader struct {
	store             *store.Store
	dedup             *dedup.Dedup
	log               *zap.Logger
	threadResetWindow time.Duration
	dedupTTL          time.Duration
}

func New(st *store.Store, dd *dedup.Dedup, log *zap.Logger) *Threader {
	return &Threader{
		store:             st,
		dedup:             dd,
		log:               log,
		threadResetWindow: 30 * 24 * time.Hour,
		dedupTTL:          7 * 24 * time.Hour,
	}
}

// Configure overrides window + TTL from the config package.
func (t *Threader) Configure(threadReset, dedupTTL time.Duration) {
	if threadReset > 0 {
		t.threadResetWindow = threadReset
	}
	if dedupTTL > 0 {
		t.dedupTTL = dedupTTL
	}
}

// OnMessage processes one message event. Idempotent: a duplicate webhook
// returns nil without writing anything. The conversation ID and a
// "created" flag are returned for observability.
func (t *Threader) OnMessage(ctx context.Context, evt MessageEvent) (uuid.UUID, bool, error) {
	if evt.MessageID == "" || evt.TenantID == "" || evt.ProjectID == "" {
		return uuid.Nil, false, errors.New("messageId, tenantId, and projectId are required")
	}

	// Dedup on provider webhooks: same (provider, provider_msg_id, kind)
	// twice within dedupTTL is dropped.
	if evt.Direction == "INBOUND" && evt.Provider != "" && evt.ProviderMessageID != "" {
		seen, err := t.dedup.SeenWebhook(ctx, evt.Provider, evt.ProviderMessageID, evt.Kind, t.dedupTTL)
		if err != nil {
			// Dedup outage shouldn't drop messages — log and continue.
			t.log.Warn("dedup check failed; processing anyway", zap.Error(err))
		} else if seen {
			t.log.Debug("dropped duplicate webhook",
				zap.String("provider", evt.Provider),
				zap.String("providerMessageId", evt.ProviderMessageID),
				zap.String("kind", evt.Kind))
			return uuid.Nil, false, nil
		}
	}

	tenantID, err := uuid.Parse(evt.TenantID)
	if err != nil {
		return uuid.Nil, false, err
	}
	projectID, err := uuid.Parse(evt.ProjectID)
	if err != nil {
		return uuid.Nil, false, err
	}
	messageID, err := uuid.Parse(evt.MessageID)
	if err != nil {
		return uuid.Nil, false, err
	}
	var contactID *uuid.UUID
	if evt.ContactID != nil && *evt.ContactID != "" {
		cid, err := uuid.Parse(*evt.ContactID)
		if err != nil {
			return uuid.Nil, false, err
		}
		contactID = &cid
	}
	var authorID *uuid.UUID
	if evt.AuthorID != nil && *evt.AuthorID != "" {
		aid, err := uuid.Parse(*evt.AuthorID)
		if err == nil {
			authorID = &aid
		}
	}

	conv, created, err := t.store.FindOrCreateConversation(
		ctx, tenantID, projectID, contactID, evt.Channel, evt.ExternalThreadID, t.threadResetWindow,
	)
	if err != nil {
		return uuid.Nil, false, err
	}

	authorType := evt.AuthorType
	if authorType == "" {
		if evt.Direction == "INBOUND" {
			authorType = "CONTACT"
		} else {
			authorType = "SYSTEM"
		}
	}

	occurred := evt.OccurredAt
	if occurred.IsZero() {
		occurred = time.Now()
	}

	if err := t.store.AttachMessage(ctx, conv.ID, tenantID, messageID, evt.Direction, authorID, authorType, occurred); err != nil {
		return uuid.Nil, false, err
	}
	return conv.ID, created, nil
}
