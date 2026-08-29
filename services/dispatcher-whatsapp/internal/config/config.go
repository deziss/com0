package config

import (
	"fmt"
	"os"
	"strconv"
)

type Config struct {
	DatabaseURL  string
	RabbitMQURL  string
	KafkaBrokers string
	RedisURL     string
	Queue        string
	DLQ          string
	Exchange     string
	RoutingKey   string
	Concurrency  int
	MetricsAddr  string
	OTLPEndpoint string

	MetaPhoneID     string
	MetaAccessToken string
	MetaAPIVersion  string
	WA360APIKey     string
	WA360BaseURL    string

	TwilioAccountSID   string
	TwilioAuthToken    string
	TwilioWhatsAppFrom string
}

func Load() (*Config, error) {
	cfg := &Config{
		DatabaseURL:        os.Getenv("DATABASE_URL"),
		RabbitMQURL:        os.Getenv("RABBITMQ_URL"),
		KafkaBrokers:       getOr("KAFKA_BROKERS", "localhost:9092"),
		RedisURL:           getOr("REDIS_URL", "redis://localhost:6379/0"),
		Queue:              getOr("DISPATCHER_QUEUE", "com0.dispatch.whatsapp"),
		DLQ:                getOr("DISPATCHER_DLQ", "com0.dispatch.whatsapp.dlq"),
		Exchange:           getOr("DISPATCHER_EXCHANGE", "com0.dispatch"),
		RoutingKey:         getOr("DISPATCHER_ROUTING_KEY", "whatsapp"),
		Concurrency:        getInt("DISPATCHER_CONCURRENCY", 16),
		MetricsAddr:        getOr("DISPATCHER_METRICS_ADDR", ":9103"),
		OTLPEndpoint:       getOr("OTEL_EXPORTER_OTLP_ENDPOINT", "localhost:4317"),
		MetaPhoneID:        os.Getenv("META_WHATSAPP_PHONE_ID"),
		MetaAccessToken:    os.Getenv("META_WHATSAPP_ACCESS_TOKEN"),
		MetaAPIVersion:     getOr("META_WHATSAPP_API_VERSION", "v21.0"),
		WA360APIKey:        os.Getenv("WA_360DIALOG_API_KEY"),
		WA360BaseURL:       getOr("WA_360DIALOG_BASE_URL", "https://waba.360dialog.io"),
		TwilioAccountSID:   os.Getenv("TWILIO_ACCOUNT_SID"),
		TwilioAuthToken:    os.Getenv("TWILIO_AUTH_TOKEN"),
		TwilioWhatsAppFrom: os.Getenv("TWILIO_WHATSAPP_FROM"),
	}
	if cfg.DatabaseURL == "" {
		return nil, fmt.Errorf("DATABASE_URL is required")
	}
	if cfg.RabbitMQURL == "" {
		return nil, fmt.Errorf("RABBITMQ_URL is required")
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
