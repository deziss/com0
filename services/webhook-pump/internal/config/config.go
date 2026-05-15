package config

import (
	"fmt"
	"os"
	"strconv"
	"time"
)

type Config struct {
	DatabaseURL    string
	Concurrency    int
	ClaimBatchSize int
	PollInterval   time.Duration
	HTTPTimeout    time.Duration
	MaxAttempts    int
	MetricsAddr    string
}

func Load() (*Config, error) {
	cfg := &Config{
		DatabaseURL:    os.Getenv("DATABASE_URL"),
		Concurrency:    getInt("WEBHOOK_PUMP_CONCURRENCY", 32),
		ClaimBatchSize: getInt("WEBHOOK_PUMP_BATCH_SIZE", 64),
		PollInterval:   time.Duration(getInt("WEBHOOK_PUMP_POLL_MS", 500)) * time.Millisecond,
		HTTPTimeout:    time.Duration(getInt("WEBHOOK_PUMP_HTTP_TIMEOUT_MS", 10_000)) * time.Millisecond,
		MaxAttempts:    getInt("WEBHOOK_PUMP_MAX_ATTEMPTS", 12),
		MetricsAddr:    getOr("WEBHOOK_PUMP_METRICS_ADDR", ":9110"),
	}
	if cfg.DatabaseURL == "" {
		return nil, fmt.Errorf("DATABASE_URL is required")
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
