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

	// Provider creds
	TwilioAccountSID string
	TwilioAuthToken  string
	VonageAPIKey     string
	VonageAPISecret  string
	VonageAppID      string
	MessageBirdKey   string
	PlivoAuthID      string
	PlivoAuthToken   string
	SinchServicePlan string
	SinchAPIToken    string
	InfobipBaseURL   string
	InfobipAPIKey    string
	KaleyraSID       string
	KaleyraAPIKey    string

	// India DLT providers need the registered sender/principal-entity
	// alongside the API key, so they take a struct rather than two strings.
	MSG91AuthKey  string
	MSG91SenderID string
	MSG91Route    string
	GupshupAPIKey string
	GupshupUserID string
	GupshupMethod string
}

func Load() (*Config, error) {
	cfg := &Config{
		DatabaseURL:      os.Getenv("DATABASE_URL"),
		RabbitMQURL:      os.Getenv("RABBITMQ_URL"),
		KafkaBrokers:     getOr("KAFKA_BROKERS", "localhost:9092"),
		RedisURL:         getOr("REDIS_URL", "redis://localhost:6379/0"),
		Queue:            getOr("DISPATCHER_QUEUE", "com0.dispatch.sms"),
		DLQ:              getOr("DISPATCHER_DLQ", "com0.dispatch.sms.dlq"),
		Exchange:         getOr("DISPATCHER_EXCHANGE", "com0.dispatch"),
		RoutingKey:       getOr("DISPATCHER_ROUTING_KEY", "sms"),
		Concurrency:      getInt("DISPATCHER_CONCURRENCY", 32),
		MetricsAddr:      getOr("DISPATCHER_METRICS_ADDR", ":9102"),
		OTLPEndpoint:     getOr("OTEL_EXPORTER_OTLP_ENDPOINT", "localhost:4317"),
		TwilioAccountSID: os.Getenv("TWILIO_ACCOUNT_SID"),
		TwilioAuthToken:  os.Getenv("TWILIO_AUTH_TOKEN"),
		VonageAPIKey:     os.Getenv("VONAGE_API_KEY"),
		VonageAPISecret:  os.Getenv("VONAGE_API_SECRET"),
		VonageAppID:      os.Getenv("VONAGE_APPLICATION_ID"),
		MessageBirdKey:   os.Getenv("MESSAGEBIRD_ACCESS_KEY"),
		PlivoAuthID:      os.Getenv("PLIVO_AUTH_ID"),
		PlivoAuthToken:   os.Getenv("PLIVO_AUTH_TOKEN"),
		SinchServicePlan: os.Getenv("SINCH_SERVICE_PLAN_ID"),
		SinchAPIToken:    os.Getenv("SINCH_API_TOKEN"),
		InfobipBaseURL:   os.Getenv("INFOBIP_BASE_URL"),
		InfobipAPIKey:    os.Getenv("INFOBIP_API_KEY"),
		KaleyraSID:       os.Getenv("KALEYRA_SID"),
		KaleyraAPIKey:    os.Getenv("KALEYRA_API_KEY"),
		MSG91AuthKey:     os.Getenv("MSG91_AUTH_KEY"),
		MSG91SenderID:    os.Getenv("MSG91_SENDER_ID"),
		MSG91Route:       getOr("MSG91_ROUTE", "4"),
		GupshupAPIKey:    os.Getenv("GUPSHUP_API_KEY"),
		GupshupUserID:    os.Getenv("GUPSHUP_USER_ID"),
		GupshupMethod:    getOr("GUPSHUP_METHOD", "TRANS"),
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
