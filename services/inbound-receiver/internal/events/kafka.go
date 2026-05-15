package events

import (
	"context"
	"encoding/json"
	"fmt"

	"github.com/twmb/franz-go/pkg/kgo"
	"go.uber.org/zap"
)

type Publisher struct {
	client *kgo.Client
	log    *zap.Logger
}

func NewKafkaPublisher(ctx context.Context, brokers []string, log *zap.Logger) (*Publisher, error) {
	cl, err := kgo.NewClient(
		kgo.SeedBrokers(brokers...),
		kgo.ProducerLinger(50*1_000_000),
		kgo.RequestRetries(8),
		kgo.AllowAutoTopicCreation(),
	)
	if err != nil {
		return nil, fmt.Errorf("kafka: %w", err)
	}
	if err := cl.Ping(ctx); err != nil {
		cl.Close()
		return nil, fmt.Errorf("kafka ping: %w", err)
	}
	return &Publisher{client: cl, log: log}, nil
}

func (p *Publisher) Close() { p.client.Close() }

func (p *Publisher) Publish(ctx context.Context, ev InboundEvent) error {
	buf, err := json.Marshal(ev)
	if err != nil {
		return err
	}
	topic := "com0.inbound." + lower(ev.Channel) + ".v1"
	rec := &kgo.Record{Topic: topic, Key: []byte(ev.ID), Value: buf}
	res := p.client.ProduceSync(ctx, rec)
	return res.FirstErr()
}

func lower(s string) string {
	out := make([]byte, len(s))
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c >= 'A' && c <= 'Z' {
			c += 32
		}
		out[i] = c
	}
	return string(out)
}
