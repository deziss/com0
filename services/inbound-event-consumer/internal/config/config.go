package config

import (
	"fmt"
	"os"
	"strings"
)

type Config struct {
	DatabaseURL  string
	KafkaBrokers string
	GroupID      string
	Topics       []string
	MetricsAddr  string
	OTLPEndpoint string
}

func Load() (*Config, error) {
	cfg := &Config{
		DatabaseURL:  os.Getenv("DATABASE_URL"),
		KafkaBrokers: getOr("KAFKA_BROKERS", "localhost:9092"),
		GroupID:      getOr("INBOUND_CONSUMER_GROUP", "com0-inbound-event-consumer"),
		Topics: split(getOr(
			"INBOUND_TOPICS",
			"com0.inbound.email.v1,com0.inbound.sms.v1,com0.inbound.whatsapp.v1,com0.inbound.voice.v1,com0.inbound.line.v1,com0.inbound.telegram.v1",
		)),
		MetricsAddr:  getOr("INBOUND_METRICS_ADDR", ":9120"),
		OTLPEndpoint: getOr("OTEL_EXPORTER_OTLP_ENDPOINT", "localhost:4317"),
	}
	if cfg.DatabaseURL == "" {
		return nil, fmt.Errorf("DATABASE_URL required")
	}
	return cfg, nil
}

func getOr(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}
func split(s string) []string {
	parts := strings.Split(s, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		p = strings.TrimSpace(p)
		if p != "" {
			out = append(out, p)
		}
	}
	return out
}
