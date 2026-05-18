package mirror

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
)

// Mirror runs one Kafka consumer per configured topic and republishes
// every message onto the mapped Pulsar topic. The concrete Kafka /
// Pulsar clients are interfaces here so unit tests can pass in stubs;
// the production binary wires the segmentio/kafka-go consumer and the
// apache/pulsar-client-go producer in ``mirror_prod.go`` (kept off the
// default build until those deps are vendored).
type Mirror struct {
	cfg      *Config
	consumer Consumer
	producer Producer
}

// Consumer abstracts the source. ``Poll`` returns one message at a time;
// implementations buffer internally. ``Commit`` ack's the offset *after*
// the message has been successfully republished.
type Consumer interface {
	Poll(ctx context.Context) (*Message, error)
	Commit(ctx context.Context, m *Message) error
	Close() error
}

// Producer abstracts the sink. ``Send`` is synchronous + at-least-once:
// it returns only after the broker has durably acked, so the mirror
// can commit the source offset safely.
type Producer interface {
	Send(ctx context.Context, topic string, key string, value []byte) error
	Close() error
}

// Message is the smallest transport shape we need. ``RawValue`` is the
// JSON payload; ``Key`` is the Kafka partition key, used as a fallback
// when the mapping doesn't extract a key from the payload.
type Message struct {
	Topic    string
	Key      string
	RawValue []byte
}

// New is constructor-only — the binary swaps in real clients via
// ``NewWithClients``; this signature keeps test wiring obvious.
func New(cfg *Config) (*Mirror, error) {
	return nil, fmt.Errorf(
		"production clients not wired: build with kafka-go + pulsar-client-go " +
			"and use NewWithClients in cmd/main.go",
	)
}

func NewWithClients(cfg *Config, c Consumer, p Producer) *Mirror {
	return &Mirror{cfg: cfg, consumer: c, producer: p}
}

// Close shuts down both clients. Safe to call on a partially-constructed
// Mirror because either side may be nil.
func (m *Mirror) Close() {
	if m == nil {
		return
	}
	if m.consumer != nil {
		_ = m.consumer.Close()
	}
	if m.producer != nil {
		_ = m.producer.Close()
	}
}

// Run drives the relay loop until ctx is cancelled.
//
// The loop is intentionally serial per-mirror: a single goroutine pulls
// from Kafka, publishes to Pulsar, and commits the offset. To scale,
// run more pods in the same consumer group — Kafka handles the work
// distribution. This keeps per-message ordering inside a partition
// without any extra coordination.
func (m *Mirror) Run(ctx context.Context) error {
	mappings := indexByTopic(m.cfg.Mappings)
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		default:
		}

		msg, err := m.consumer.Poll(ctx)
		if err != nil {
			return fmt.Errorf("kafka poll: %w", err)
		}
		if msg == nil {
			continue
		}
		mapping, ok := mappings[msg.Topic]
		if !ok {
			// Topic isn't in our config — commit so we don't block,
			// but log it loudly: this means the consumer subscribed to
			// a topic it has nowhere to send to.
			log.Printf("unmapped topic %q, skipping", msg.Topic)
			_ = m.consumer.Commit(ctx, msg)
			continue
		}

		key := extractKey(msg, mapping.KeyField)
		if err := m.producer.Send(ctx, mapping.PulsarTopic, key, msg.RawValue); err != nil {
			return fmt.Errorf("pulsar send (topic=%s): %w", mapping.PulsarTopic, err)
		}
		if err := m.consumer.Commit(ctx, msg); err != nil {
			return fmt.Errorf("kafka commit (topic=%s): %w", msg.Topic, err)
		}
	}
}

func indexByTopic(mappings []Mapping) map[string]Mapping {
	out := make(map[string]Mapping, len(mappings))
	for _, m := range mappings {
		out[m.KafkaTopic] = m
	}
	return out
}

// extractKey lifts ``mapping.KeyField`` out of the JSON payload when
// present; falls back to the Kafka partition key, then the empty string
// (Pulsar will round-robin).
func extractKey(msg *Message, field string) string {
	if field == "" {
		return msg.Key
	}
	var doc map[string]any
	if err := json.Unmarshal(msg.RawValue, &doc); err != nil {
		return msg.Key
	}
	if v, ok := doc[field]; ok {
		if s, ok := v.(string); ok && s != "" {
			return s
		}
	}
	return msg.Key
}
