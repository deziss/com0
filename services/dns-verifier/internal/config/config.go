package config

import (
	"fmt"
	"os"
	"strconv"
	"time"
)

type Config struct {
	DatabaseURL  string
	ScanInterval time.Duration
	BatchSize    int
	MetricsAddr  string
	// DKIM public key the platform signs outbound mail with. Customer adds
	// it under `<selector>._domainkey.<their-domain>` and we probe for it.
	// In production this is rotated quarterly + we keep a previous-key
	// grace window; for now a single static value is enough.
	DKIMPublicKey string
}

func Load() (*Config, error) {
	cfg := &Config{
		DatabaseURL:   os.Getenv("DATABASE_URL"),
		ScanInterval:  time.Duration(getInt("DNS_VERIFIER_INTERVAL_SECONDS", 300)) * time.Second,
		BatchSize:     getInt("DNS_VERIFIER_BATCH_SIZE", 100),
		MetricsAddr:   getOr("METRICS_ADDR", ":9150"),
		DKIMPublicKey: os.Getenv("DKIM_PUBLIC_KEY"),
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
func getInt(k string, def int) int {
	if v := os.Getenv(k); v != "" {
		if i, err := strconv.Atoi(v); err == nil {
			return i
		}
	}
	return def
}
