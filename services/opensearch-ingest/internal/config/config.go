package config

import (
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"
)

type Config struct {
	KafkaBrokers   string
	GroupID        string
	Topics         []string
	OpenSearchURL  string
	OpenSearchUser string
	OpenSearchPass string
	BatchSize      int
	BatchBytes     int
	FlushInterval  time.Duration
	MetricsAddr    string
}

func Load() (*Config, error) {
	cfg := &Config{
		KafkaBrokers:   getOr("KAFKA_BROKERS", "localhost:9092"),
		GroupID:        getOr("OPENSEARCH_INGEST_GROUP", "com0-opensearch-ingest"),
		Topics:         splitCSV(getOr("OPENSEARCH_INGEST_TOPICS", "com0.events.message.v1")),
		OpenSearchURL:  getOr("OPENSEARCH_URL", "http://localhost:9200"),
		OpenSearchUser: os.Getenv("OPENSEARCH_USER"),
		OpenSearchPass: os.Getenv("OPENSEARCH_PASS"),
		BatchSize:      getInt("BATCH_SIZE", 500),
		BatchBytes:     getInt("BATCH_BYTES", 5*1024*1024),
		FlushInterval:  time.Duration(getInt("FLUSH_INTERVAL_MS", 1000)) * time.Millisecond,
		MetricsAddr:    getOr("METRICS_ADDR", ":9145"),
	}
	if cfg.OpenSearchURL == "" {
		return nil, fmt.Errorf("OPENSEARCH_URL required")
	}
	return cfg, nil
}

func getOr(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}
func getInt(k string, def int) int {
	if v := os.Getenv(k); v != "" {
		if i, err := strconv.Atoi(v); err == nil {
			return i
		}
	}
	return def
}
func splitCSV(s string) []string {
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
