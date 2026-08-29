package config

import (
	"fmt"
	"os"
	"strconv"
)

// Config is the runtime configuration for dispatcher-email. All values come
// from environment variables — same .env keys as the rest of the platform.
type Config struct {
	DatabaseURL  string
	RabbitMQURL  string
	KafkaBrokers string
	RedisURL     string
	Queue        string // e.g. "com0.dispatch.email"
	DLQ          string
	Exchange     string
	RoutingKey   string
	Concurrency  int
	MetricsAddr  string
	OTLPEndpoint string

	// Provider creds — only the ones present at startup are activated.
	SendGridAPIKey      string
	MailgunAPIKey       string
	MailgunDomain       string
	MailgunRegion       string
	AWSRegion           string
	SESConfigurationSet string
	PostmarkServerToken string
	SMTPHost            string
	SMTPPort            int
	SMTPUser            string
	SMTPPass            string
	// SMTPUseTLS selects implicit TLS (port 465) over STARTTLS (587).
	SMTPUseTLS bool
}

func Load() (*Config, error) {
	cfg := &Config{
		DatabaseURL:         os.Getenv("DATABASE_URL"),
		RabbitMQURL:         os.Getenv("RABBITMQ_URL"),
		KafkaBrokers:        getOr("KAFKA_BROKERS", "localhost:9092"),
		RedisURL:            getOr("REDIS_URL", "redis://localhost:6379/0"),
		Queue:               getOr("DISPATCHER_QUEUE", "com0.dispatch.email"),
		DLQ:                 getOr("DISPATCHER_DLQ", "com0.dispatch.email.dlq"),
		Exchange:            getOr("DISPATCHER_EXCHANGE", "com0.dispatch"),
		RoutingKey:          getOr("DISPATCHER_ROUTING_KEY", "email"),
		Concurrency:         getInt("DISPATCHER_CONCURRENCY", 32),
		MetricsAddr:         getOr("DISPATCHER_METRICS_ADDR", ":9101"),
		OTLPEndpoint:        getOr("OTEL_EXPORTER_OTLP_ENDPOINT", "localhost:4317"),
		SendGridAPIKey:      os.Getenv("SENDGRID_API_KEY"),
		MailgunAPIKey:       os.Getenv("MAILGUN_API_KEY"),
		MailgunDomain:       os.Getenv("MAILGUN_DOMAIN"),
		AWSRegion:           getOr("AWS_SES_REGION", "us-east-1"),
		SMTPHost:            os.Getenv("SMTP_HOST"),
		SMTPPort:            getInt("SMTP_PORT", 587),
		SMTPUser:            os.Getenv("SMTP_USER"),
		SMTPPass:            os.Getenv("SMTP_PASS"),
		MailgunRegion:       getOr("MAILGUN_REGION", "us"),
		SESConfigurationSet: os.Getenv("SES_CONFIGURATION_SET"),
		PostmarkServerToken: os.Getenv("POSTMARK_SERVER_TOKEN"),
		SMTPUseTLS:          getOr("SMTP_USE_TLS", "") == "true",
	}
	if cfg.DatabaseURL == "" {
		return nil, fmt.Errorf("DATABASE_URL is required")
	}
	if cfg.RabbitMQURL == "" {
		return nil, fmt.Errorf("RABBITMQ_URL is required")
	}
	return cfg, nil
}

func getOr(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}

func getInt(key string, def int) int {
	if v := os.Getenv(key); v != "" {
		if i, err := strconv.Atoi(v); err == nil {
			return i
		}
	}
	return def
}
