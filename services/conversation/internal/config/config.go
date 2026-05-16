// Configuration via environment.
//
// Sensible dev defaults so the docker-compose stack boots without a
// 50-line .env. Production overrides everything via Kubernetes ConfigMap +
// Secret — same variable names.

package config

import (
	"errors"
	"os"
	"strconv"
	"time"
)

type Config struct {
	PostgresURL string
	RedisURL    string
	RabbitURL   string
	HTTPAddr    string

	// QueueName is the topic the inbound-event-consumer publishes to.
	QueueName string

	// ThreadResetWindow is how long after the last activity on a
	// conversation a new inbound from the same contact opens a fresh
	// thread instead of attaching to the old one. 30 days matches the
	// industry default for transactional support inboxes.
	ThreadResetWindow time.Duration

	// CrossChannelThreading enables merging inbounds across channels for
	// the same contact into one conversation. Off by default — operators
	// almost always want a per-channel thread.
	CrossChannelThreading bool

	// IdempotencyTTL is how long we remember Idempotency-Key → response
	// mappings. Stripe uses 24h; we match.
	IdempotencyTTL time.Duration

	// DedupTTL is how long we remember a seen (provider, providerMessageId)
	// before allowing a duplicate. 7 days handles every realistic webhook
	// retry policy.
	DedupTTL time.Duration

	OTLPEndpoint string
}

func Load() (Config, error) {
	c := Config{
		PostgresURL:           env("DATABASE_URL", ""),
		RedisURL:              env("REDIS_URL", "redis://localhost:6379/3"),
		RabbitURL:             env("RABBITMQ_URL", "amqp://guest:guest@localhost:5672/"),
		HTTPAddr:              env("HTTP_ADDR", ":8085"),
		QueueName:             env("CONVERSATION_QUEUE", "com0.conversation.events"),
		ThreadResetWindow:     envDuration("CONV_THREAD_RESET_WINDOW", 30*24*time.Hour),
		CrossChannelThreading: envBool("CONV_CROSS_CHANNEL_THREADING", false),
		IdempotencyTTL:        envDuration("IDEMPOTENCY_TTL", 24*time.Hour),
		DedupTTL:              envDuration("DEDUP_TTL", 7*24*time.Hour),
		OTLPEndpoint:          env("OTEL_EXPORTER_OTLP_ENDPOINT", ""),
	}
	if c.PostgresURL == "" {
		return c, errors.New("DATABASE_URL is required")
	}
	return c, nil
}

func env(key, def string) string {
	if v, ok := os.LookupEnv(key); ok && v != "" {
		return v
	}
	return def
}

func envDuration(key string, def time.Duration) time.Duration {
	if v, ok := os.LookupEnv(key); ok && v != "" {
		if d, err := time.ParseDuration(v); err == nil {
			return d
		}
	}
	return def
}

func envBool(key string, def bool) bool {
	if v, ok := os.LookupEnv(key); ok && v != "" {
		if b, err := strconv.ParseBool(v); err == nil {
			return b
		}
	}
	return def
}
