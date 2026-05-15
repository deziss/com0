// Package events publishes the message-state-change events to the Kafka
// `com0.events.message.v1` topic so analytics/audit/customer streams can
// observe deliveries without hitting Postgres.
package events

import (
	"context"
	"encoding/json"
	"strings"
	"time"

	"github.com/twmb/franz-go/pkg/kgo"
	"go.uber.org/zap"
)

type Publisher struct {
	cl  *kgo.Client
	log *zap.Logger
}

func NewKafka(ctx context.Context, brokersCSV string, log *zap.Logger) (*Publisher, error) {
	brokers := strings.Split(brokersCSV, ",")
	cl, err := kgo.NewClient(
		kgo.SeedBrokers(brokers...),
		kgo.ProducerLinger(50*time.Millisecond),
		kgo.RequestRetries(8),
		kgo.AllowAutoTopicCreation(),
	)
	if err != nil {
		return nil, err
	}
	if err := cl.Ping(ctx); err != nil {
		cl.Close()
		return nil, err
	}
	return &Publisher{cl: cl, log: log}, nil
}

func (p *Publisher) Close() { p.cl.Close() }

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
	Details           map[string]any `json:"details,omitempty"`
}

func (p *Publisher) Publish(ctx context.Context, ev MessageEvent) {
	buf, err := json.Marshal(ev)
	if err != nil {
		p.log.Warn("kafka marshal", zap.Error(err))
		return
	}
	rec := &kgo.Record{
		Topic: "com0.events.message.v1",
		Key:   []byte(ev.MessageID),
		Value: buf,
	}
	p.cl.Produce(ctx, rec, func(_ *kgo.Record, err error) {
		if err != nil {
			p.log.Warn("kafka produce", zap.Error(err))
		}
	})
}
