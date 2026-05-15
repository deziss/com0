package config

import (
	"fmt"
	"os"
)

type Config struct {
	DatabaseURL  string
	TemporalAddr string
	TemporalNS   string
	TaskQueue    string
	MetricsAddr  string
}

func Load() (*Config, error) {
	cfg := &Config{
		DatabaseURL:  os.Getenv("DATABASE_URL"),
		TemporalAddr: getOr("TEMPORAL_ADDR", "localhost:7233"),
		TemporalNS:   getOr("TEMPORAL_NAMESPACE", "default"),
		TaskQueue:    getOr("TEMPORAL_TASK_QUEUE", "com0-workflows"),
		MetricsAddr:  getOr("WORKFLOW_METRICS_ADDR", ":9140"),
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
