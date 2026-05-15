// Package ingest takes Kafka batches → translates each MessageEvent into
// a pair of OpenSearch ops (events index + denorm messages index) → bulk
// indexes. The pair pattern means a query can either dig through the raw
// event log or hit the per-message latest-state view; the dashboard uses
// both depending on whether you're filtering or browsing.
package ingest

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/com0/com0/services/opensearch-ingest/internal/opensearch"
	"github.com/twmb/franz-go/pkg/kgo"
	"go.uber.org/zap"
)

type Options struct {
	BatchSize     int
	BatchBytes    int
	FlushInterval time.Duration
	Logger        *zap.Logger
}

type Pipeline struct {
	osc  *opensearch.Client
	opts *Options
}

func New(osc *opensearch.Client, opts *Options) *Pipeline {
	return &Pipeline{osc: osc, opts: opts}
}

// MessageEvent — incoming wire shape from com0.events.message.v1.
type MessageEvent struct {
	MessageID         string         `json:"messageId"`
	TenantID          string         `json:"tenantId"`
	ProjectID         string         `json:"projectId"`
	Channel           string         `json:"channel"`
	Kind              string         `json:"kind"`
	Status            string         `json:"status"`
	Provider          string         `json:"provider,omitempty"`
	ProviderMessageID string         `json:"providerMessageId,omitempty"`
	OccurredAt        time.Time      `json:"occurredAt"`
	ToIdentifier      string         `json:"toIdentifier,omitempty"`
	FromIdentifier    string         `json:"fromIdentifier,omitempty"`
	Subject           string         `json:"subject,omitempty"`
	Body              string         `json:"body,omitempty"`
	Details           map[string]any `json:"details,omitempty"`
}

// Handle is the consumer-facing entry point. We split the batch into per-
// month indices (so each month is a discrete shard set) and run a single
// bulk request per OpenSearch round-trip.
func (p *Pipeline) Handle(ctx context.Context, records []*kgo.Record) error {
	ops := make([]opensearch.BulkOp, 0, len(records)*2)
	for _, r := range records {
		var ev MessageEvent
		if err := json.Unmarshal(r.Value, &ev); err != nil {
			p.opts.Logger.Debug("decode failed; skipping", zap.Error(err))
			continue
		}
		if ev.OccurredAt.IsZero() {
			ev.OccurredAt = r.Timestamp
		}
		suffix := ev.OccurredAt.UTC().Format("200601")
		eventsIdx := "com0-message-events-" + suffix
		messagesIdx := "com0-messages-" + suffix

		// Event row — append-only, doc id is unique per event so retries
		// upsert (no duplicates after a Kafka redelivery).
		eventDoc := map[string]any{
			"messageId":         ev.MessageID,
			"tenantId":          ev.TenantID,
			"projectId":         ev.ProjectID,
			"channel":           ev.Channel,
			"kind":              ev.Kind,
			"status":            ev.Status,
			"provider":          nullable(ev.Provider),
			"providerMessageId": nullable(ev.ProviderMessageID),
			"toIdentifier":      nullable(ev.ToIdentifier),
			"fromIdentifier":    nullable(ev.FromIdentifier),
			"subject":           nullable(ev.Subject),
			"body":              nullable(ev.Body),
			"occurredAt":        ev.OccurredAt.UTC(),
			"details":           ev.Details,
		}
		eventID := fmt.Sprintf("%s:%d", ev.MessageID, ev.OccurredAt.UnixNano())
		ops = append(ops, opensearch.BulkOp{
			Action: "index",
			Index:  eventsIdx,
			ID:     eventID,
			Source: eventDoc,
		})

		// Latest-state row — keyed by messageId, updated in place. We use
		// upsert so the very first event creates the row; subsequent ones
		// patch only the fields we care about.
		ops = append(ops, opensearch.BulkOp{
			Action: "update",
			Index:  messagesIdx,
			ID:     ev.MessageID,
			UpdateOn: map[string]any{
				"messageId":         ev.MessageID,
				"tenantId":          ev.TenantID,
				"projectId":         ev.ProjectID,
				"channel":           ev.Channel,
				"latestStatus":      ev.Status,
				"latestKind":        ev.Kind,
				"toIdentifier":      nullable(ev.ToIdentifier),
				"fromIdentifier":    nullable(ev.FromIdentifier),
				"providerMessageId": nullable(ev.ProviderMessageID),
				"updatedAt":         ev.OccurredAt.UTC(),
			},
		})
	}
	if len(ops) == 0 {
		return nil
	}
	if err := p.osc.Bulk(ctx, ops); err != nil {
		return fmt.Errorf("bulk: %w", err)
	}
	p.opts.Logger.Debug("flushed", zap.Int("ops", len(ops)), zap.Int("records", len(records)))
	return nil
}

func nullable(s string) any {
	if s == "" {
		return nil
	}
	return s
}
