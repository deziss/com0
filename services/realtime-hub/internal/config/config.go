package config

import (
	"fmt"
	"os"
)

type Config struct {
	ListenAddr string
	RedisURL   string
	JWTSecret  string
	OTLP       string
}

func Load() (*Config, error) {
	cfg := &Config{
		ListenAddr: getOr("REALTIME_LISTEN_ADDR", ":4000"),
		RedisURL:   getOr("REDIS_URL", "redis://localhost:6379/0"),
		JWTSecret:  os.Getenv("JWT_SECRET"),
		OTLP:       getOr("OTEL_EXPORTER_OTLP_ENDPOINT", "localhost:4317"),
	}
	if cfg.JWTSecret == "" {
		return nil, fmt.Errorf("JWT_SECRET is required")
	}
	return cfg, nil
}

func getOr(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}
