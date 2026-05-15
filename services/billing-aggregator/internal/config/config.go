package config

import (
	"fmt"
	"os"
	"strconv"
	"time"
)

type Config struct {
	DatabaseURL     string
	StripeSecretKey string
	AggregateEvery  time.Duration
	InvoiceEvery    time.Duration
	MetricsAddr     string
}

func Load() (*Config, error) {
	cfg := &Config{
		DatabaseURL:     os.Getenv("DATABASE_URL"),
		StripeSecretKey: os.Getenv("STRIPE_SECRET_KEY"),
		AggregateEvery:  time.Duration(getInt("AGGREGATE_EVERY_SECONDS", 60)) * time.Second,
		InvoiceEvery:    time.Duration(getInt("INVOICE_EVERY_SECONDS", 3600)) * time.Second,
		MetricsAddr:     getOr("BILLING_METRICS_ADDR", ":9130"),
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
