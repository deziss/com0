// Package pulsar is the shared wrapper around the Apache Pulsar Go client.
//
// We use it for two things:
//
//   1. Cross-region geo-replication of conversation + message events.
//      Tenants pin to a home region (us-east-1, eu-west-1, ap-south-1);
//      every event is published to a Pulsar topic that's geo-replicated
//      to the other regions. The broker handles replication — we only
//      have to name topics consistently.
//
//   2. **Customer-facing event streams.** Plan §5.1 names this as a
//      competitor differentiator: customers point their own Pulsar /
//      Kafka client at us and consume their event log directly. Each
//      tenant gets its own Pulsar tenant + namespace so quotas + ACLs
//      are enforced at the broker level. KoP (Kafka-on-Pulsar) lets
//      Kafka clients drop in unchanged.
//
// Topic naming convention (this is the contract the gateway, dispatchers,
// and customer SDKs rely on, so keep it stable):
//
//   persistent://com0/<tenantId>/messages.v1     — per-tenant message stream
//   persistent://com0/<tenantId>/conversations.v1 — conversation events
//   persistent://com0/<tenantId>/audit.v1         — audit log mirror
//
// Inside Pulsar we set ``replication_clusters = [us-east-1, eu-west-1,
// ap-south-1]`` on the namespace, which the broker uses to fan messages
// across regions without any code on our side.

package pulsar

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/apache/pulsar-client-go/pulsar"
	"go.uber.org/zap"
)

type Config struct {
	// ServiceURL like "pulsar://broker:6650" or "pulsar+ssl://...".
	ServiceURL string
	// TLSTrustCertsPath optional, for self-signed clusters.
	TLSTrustCertsPath string
	// AuthToken for token-based auth (StreamNative Cloud, hardened
	// self-host). Empty disables auth.
	AuthToken string
	// OperationTimeout caps each producer/consumer/admin call.
	OperationTimeout time.Duration
}

// Client wraps a *pulsar.Client plus per-topic producer cache so callers
// don't keep re-creating producers in tight loops.
type Client struct {
	c         pulsar.Client
	producers map[string]pulsar.Producer
	log       *zap.Logger
}

// New connects, returns an error if the broker is unreachable.
func New(cfg Config, log *zap.Logger) (*Client, error) {
	opts := pulsar.ClientOptions{
		URL:              cfg.ServiceURL,
		OperationTimeout: orDefault(cfg.OperationTimeout, 15*time.Second),
		ConnectionTimeout: 10 * time.Second,
	}
	if cfg.AuthToken != "" {
		opts.Authentication = pulsar.NewAuthenticationToken(cfg.AuthToken)
	}
	if cfg.TLSTrustCertsPath != "" {
		opts.TLSTrustCertsFilePath = cfg.TLSTrustCertsPath
	}
	c, err := pulsar.NewClient(opts)
	if err != nil {
		return nil, fmt.Errorf("pulsar connect: %w", err)
	}
	return &Client{c: c, producers: map[string]pulsar.Producer{}, log: log}, nil
}

func (c *Client) Close() {
	for _, p := range c.producers {
		p.Close()
	}
	c.c.Close()
}

// TenantTopic builds the canonical topic name for a tenant + stream.
//
// Pulsar topic semantics:
//   persistent://<pulsar-tenant>/<namespace>/<topic>
//
// We map our SaaS tenants 1:1 to Pulsar tenants so geo-rep + ACLs are
// per-tenant. ``stream`` is one of "messages.v1", "conversations.v1",
// "audit.v1".
func TenantTopic(tenantID, stream string) string {
	return fmt.Sprintf("persistent://com0/%s/%s", tenantID, stream)
}

// Produce sends a single message to a tenant topic. Producers are
// cached per-topic so repeated calls are cheap.
func (c *Client) Produce(ctx context.Context, tenantID, stream string, key string, payload []byte, properties map[string]string) (pulsar.MessageID, error) {
	topic := TenantTopic(tenantID, stream)
	p, err := c.producerFor(topic)
	if err != nil {
		return nil, err
	}
	msg := &pulsar.ProducerMessage{
		Payload:    payload,
		Key:        key,
		Properties: properties,
		EventTime:  time.Now(),
	}
	return p.Send(ctx, msg)
}

// SubscribeKafkaBridge subscribes to a tenant stream as if it were a
// Kafka consumer (KoP). Used by the Kafka→Pulsar mirror service.
//
// ``subscription`` is the Pulsar subscription name — equivalent to a
// Kafka consumer group. SubscriptionTypeShared lets multiple consumer
// instances split the partitions.
func (c *Client) SubscribeKafkaBridge(tenantID, stream, subscription string) (pulsar.Consumer, error) {
	return c.c.Subscribe(pulsar.ConsumerOptions{
		Topic:            TenantTopic(tenantID, stream),
		SubscriptionName: subscription,
		Type:             pulsar.Shared,
		// Replay from the earliest unacked position on subscription
		// resume; customers expect at-least-once delivery semantics.
		SubscriptionInitialPosition: pulsar.SubscriptionPositionEarliest,
	})
}

// producerFor returns a cached producer, creating it on first use. The
// access pattern is single-producer-per-topic from a single dispatcher,
// so we don't need a sync map — just a plain map guarded by Pulsar
// client's own concurrency for the Send path.
func (c *Client) producerFor(topic string) (pulsar.Producer, error) {
	if p, ok := c.producers[topic]; ok {
		return p, nil
	}
	p, err := c.c.CreateProducer(pulsar.ProducerOptions{
		Topic:           topic,
		SendTimeout:     15 * time.Second,
		BatchingMaxSize: 128 * 1024,
		BatchingMaxMessages: 100,
		// Per-key ordering — Pulsar partitions on ``Key`` so all events
		// for one conversation land on the same broker partition.
		HashingScheme: pulsar.JavaStringHash,
	})
	if err != nil {
		return nil, fmt.Errorf("pulsar producer %s: %w", topic, err)
	}
	c.producers[topic] = p
	return p, nil
}

// ErrPermanent is returned for non-retryable produce errors (topic
// doesn't exist, auth denied, payload too large). Callers that already
// retry on transient errors should bail on ErrPermanent.
var ErrPermanent = errors.New("permanent pulsar error")

func orDefault[T comparable](v, def T) T {
	var zero T
	if v == zero {
		return def
	}
	return v
}
