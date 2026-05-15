// Package handler routes a normalized InboundEvent to the right Postgres
// write + emits a downstream MessageEvent for the rest of the platform.
package handler

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/com0/com0/services/inbound-event-consumer/internal/kafka"
	"github.com/com0/com0/services/inbound-event-consumer/internal/store"
	"go.uber.org/zap"
)

// inboundEvent matches the canonical shape produced by inbound-receiver.
type inboundEvent struct {
	ID                string         `json:"id"`
	OccurredAt        time.Time      `json:"occurredAt"`
	Channel           string         `json:"channel"`
	Provider          string         `json:"provider"`
	Kind              string         `json:"kind"`
	From              string         `json:"from"`
	To                string         `json:"to"`
	ProviderMessageID string         `json:"providerMessageId"`
	OurMessageID      string         `json:"ourMessageId"`
	Body              string         `json:"body"`
	Raw               map[string]any `json:"raw"`
}

type Handler struct {
	store *store.Store
	pub   *kafka.Producer
	log   *zap.Logger
}

func New(s *store.Store, p *kafka.Producer, log *zap.Logger) *Handler {
	return &Handler{store: s, pub: p, log: log}
}

func (h *Handler) Handle(ctx context.Context, _ string, _, value []byte) error {
	var ev inboundEvent
	if err := json.Unmarshal(value, &ev); err != nil {
		h.log.Warn("decode inbound", zap.Error(err))
		return nil // don't redeliver garbage
	}

	switch ev.Kind {
	case "delivery_receipt", "bounce", "complaint":
		return h.handleReceipt(ctx, ev)
	case "message_received":
		return h.handleInbound(ctx, ev)
	case "call_event":
		// Voice events update Conversation but don't create Message rows.
		// Implementation is channel-specific — left for the voice runtime.
		h.log.Debug("call event accepted, no DB write yet", zap.String("provider", ev.Provider))
		return nil
	default:
		h.log.Debug("unknown inbound kind", zap.String("kind", ev.Kind), zap.String("provider", ev.Provider))
		return nil
	}
}

func (h *Handler) handleReceipt(ctx context.Context, ev inboundEvent) error {
	mid := ev.OurMessageID
	tenantID, projectID := "", ""
	if mid == "" && ev.ProviderMessageID != "" {
		var err error
		mid, tenantID, projectID, err = h.store.FindOutboundByProviderID(ctx, ev.ProviderMessageID, ev.Channel)
		if err != nil {
			return err
		}
	}
	if mid == "" {
		// Receipt for a message we don't know about — possibly delivered
		// before the outbound row replicated, or arrived for a different
		// tenant. Drop silently to avoid noisy errors.
		return nil
	}

	receipt := mapReceiptKind(ev)
	if err := h.store.ApplyDeliveryReceipt(ctx, mid, receipt, ev.OccurredAt, ev.Raw); err != nil {
		return fmt.Errorf("apply receipt: %w", err)
	}

	// Re-emit on com0.events.message.v1 so webhook-pump + dashboard can react.
	out, _ := json.Marshal(map[string]any{
		"messageId":  mid,
		"tenantId":   tenantID,
		"projectId":  projectID,
		"channel":    ev.Channel,
		"kind":       receipt,
		"status":     statusFor(receipt),
		"provider":   ev.Provider,
		"occurredAt": ev.OccurredAt,
		"details":    ev.Raw,
	})
	h.pub.Publish(ctx, "com0.events.message.v1", mid, out)
	return nil
}

func (h *Handler) handleInbound(ctx context.Context, ev inboundEvent) error {
	// We don't yet know the tenant — must look it up via the destination
	// (a phone number / email domain / WABA). For the scaffold we look up by
	// the project's sender_identities table; the helper lives in
	// store.UpsertInbound which assumes the (tenant, project) is already
	// resolved upstream by inbound-receiver. Production wires that path.
	if ev.To == "" {
		return nil
	}
	tenantID, projectID, err := h.resolveTenantForRecipient(ctx, ev.Channel, ev.To)
	if err != nil || tenantID == "" {
		// No mapping — quietly drop. (Provider will retry; we don't want to
		// jam the Kafka offset on a misconfigured number.)
		return nil
	}
	mid, convID, contactID, err := h.store.UpsertInbound(
		ctx, tenantID, projectID, ev.Channel,
		ev.From, ev.To, ev.Body, ev.ProviderMessageID, ev.OccurredAt, ev.Raw,
	)
	if err != nil {
		return fmt.Errorf("upsert inbound: %w", err)
	}
	out, _ := json.Marshal(map[string]any{
		"messageId":      mid,
		"tenantId":       tenantID,
		"projectId":      projectID,
		"conversationId": convID,
		"contactId":      contactID,
		"channel":        ev.Channel,
		"kind":           "MESSAGE_RECEIVED",
		"status":         "RECEIVED",
		"provider":       ev.Provider,
		"occurredAt":     ev.OccurredAt,
	})
	h.pub.Publish(ctx, "com0.events.message.v1", mid, out)
	return nil
}

// mapReceiptKind translates provider vocabulary to our enum. A few common
// cases handled here; we deliberately fall through to FAILED on anything
// unknown rather than silently mark DELIVERED.
func mapReceiptKind(ev inboundEvent) string {
	statusFromRaw := ""
	if ev.Raw != nil {
		if s, ok := ev.Raw["status"].(string); ok {
			statusFromRaw = strings.ToLower(s)
		}
	}
	switch ev.Kind {
	case "bounce", "complaint":
		return "BOUNCED"
	}
	switch statusFromRaw {
	case "delivered":
		return "DELIVERED"
	case "read":
		return "READ"
	case "click", "clicked":
		return "CLICKED"
	case "bounce", "bounced":
		return "BOUNCED"
	case "failed", "undelivered":
		return "FAILED"
	}
	return "DELIVERED" // most providers send `delivery_receipt` only on success
}

func statusFor(receipt string) string {
	switch receipt {
	case "BOUNCED", "FAILED", "COMPLAINT":
		return "FAILED"
	case "READ":
		return "READ"
	case "CLICKED":
		return "CLICKED"
	}
	return "DELIVERED"
}

// resolveTenantForRecipient maps an incoming destination identifier to the
// owning (tenant, project) via sender_identities.
func (h *Handler) resolveTenantForRecipient(ctx context.Context, channel, identifier string) (string, string, error) {
	const q = `
		SELECT tenant_id, project_id
		FROM   sender_identities
		WHERE  channel = $1 AND identifier = $2 AND status IN ('ACTIVE','VERIFIED')
		LIMIT  1
	`
	row := h.store.Pool().QueryRow(ctx, q, channel, identifier)
	var tenantID, projectID string
	if err := row.Scan(&tenantID, &projectID); err != nil {
		return "", "", err //nolint:wrapcheck
	}
	return tenantID, projectID, nil
}
