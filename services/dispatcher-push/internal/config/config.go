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
	Queue        string
	DLQ          string
	Exchange     string
	RoutingKey   string
	Concurrency  int
	MetricsAddr  string
	OTLPEndpoint string

	// FCM uses Application Default Credentials (a service-account JSON path).
	FCMCredentialsPath string
	FCMProjectID       string

	// APNs token-based auth (preferred over the legacy cert flow).
	APNSAuthKey    string // P8 private key contents
	APNSKeyID      string
	APNSTeamID     string
	APNSBundleID   string
	APNSProduction bool

	// Web Push (VAPID) — keys are per-tenant in production, kept here as
	// fallbacks for the dev/self-host single-tenant case.
	VAPIDPublicKey  string
	VAPIDPrivateKey string
	VAPIDSubject    string

	// Huawei Push Kit (HMS) — required on Chinese-market Android builds where
	// Google Play Services is unavailable.
	HuaweiAppID     string
	HuaweiAppSecret string
}

func Load() (*Config, error) {
	cfg := &Config{
		DatabaseURL:        os.Getenv("DATABASE_URL"),
		RabbitMQURL:        os.Getenv("RABBITMQ_URL"),
		KafkaBrokers:       getOr("KAFKA_BROKERS", "localhost:9092"),
		Queue:              getOr("DISPATCHER_QUEUE", "com0.dispatch.push"),
		DLQ:                getOr("DISPATCHER_DLQ", "com0.dispatch.push.dlq"),
		Exchange:           getOr("DISPATCHER_EXCHANGE", "com0.dispatch"),
		RoutingKey:         getOr("DISPATCHER_ROUTING_KEY", "push"),
		Concurrency:        getInt("DISPATCHER_CONCURRENCY", 32),
		MetricsAddr:        getOr("DISPATCHER_METRICS_ADDR", ":9105"),
		OTLPEndpoint:       getOr("OTEL_EXPORTER_OTLP_ENDPOINT", "localhost:4317"),
		FCMCredentialsPath: os.Getenv("FCM_CREDENTIALS_PATH"),
		FCMProjectID:       os.Getenv("FCM_PROJECT_ID"),
		APNSAuthKey:        os.Getenv("APNS_AUTH_KEY"),
		APNSKeyID:          os.Getenv("APNS_KEY_ID"),
		APNSTeamID:         os.Getenv("APNS_TEAM_ID"),
		APNSBundleID:       os.Getenv("APNS_BUNDLE_ID"),
		APNSProduction:     os.Getenv("APNS_PRODUCTION") == "true",
		VAPIDPublicKey:     os.Getenv("VAPID_PUBLIC_KEY"),
		VAPIDPrivateKey:    os.Getenv("VAPID_PRIVATE_KEY"),
		VAPIDSubject:       getOr("VAPID_SUBJECT", "mailto:noreply@com0.dev"),
		HuaweiAppID:        os.Getenv("HUAWEI_APP_ID"),
		HuaweiAppSecret:    os.Getenv("HUAWEI_APP_SECRET"),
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
