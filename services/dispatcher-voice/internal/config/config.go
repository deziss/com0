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

	// Public base URL the customer's TwiML response references — must be
	// reachable from Twilio's egress IPs (production: api.com0.dev /
	// inbound-receiver service path).
	PublicBaseURL string

	TwilioAccountSID string
	TwilioAuthToken  string
	VonageAPIKey     string
	VonageAPISecret  string
	VonageAppID      string
	TelnyxAPIKey     string
	TelnyxConnection string
	PlivoAuthID      string
	PlivoAuthToken   string

	// Self-host SIP backend — Asterisk ARI or FreeSWITCH webapi. Only one is
	// active; SIPKind selects which.
	SIPKind    string // "asterisk" | "freeswitch" | "" (disabled)
	SIPBaseURL string
	SIPUser    string
	SIPPass    string
	SIPContext string // Asterisk stasis app, or FreeSWITCH dialplan context

	// ASR for the IVR `recognize` step and the conversational-IVR bridge.
	ASRProvider      string // "deepgram" | "assemblyai"
	DeepgramAPIKey   string
	AssemblyAIAPIKey string
}

func Load() (*Config, error) {
	cfg := &Config{
		DatabaseURL:      os.Getenv("DATABASE_URL"),
		RabbitMQURL:      os.Getenv("RABBITMQ_URL"),
		KafkaBrokers:     getOr("KAFKA_BROKERS", "localhost:9092"),
		Queue:            getOr("DISPATCHER_QUEUE", "com0.dispatch.voice"),
		DLQ:              getOr("DISPATCHER_DLQ", "com0.dispatch.voice.dlq"),
		Exchange:         getOr("DISPATCHER_EXCHANGE", "com0.dispatch"),
		RoutingKey:       getOr("DISPATCHER_ROUTING_KEY", "voice"),
		Concurrency:      getInt("DISPATCHER_CONCURRENCY", 16),
		MetricsAddr:      getOr("DISPATCHER_METRICS_ADDR", ":9104"),
		OTLPEndpoint:     getOr("OTEL_EXPORTER_OTLP_ENDPOINT", "localhost:4317"),
		PublicBaseURL:    getOr("PUBLIC_BASE_URL", "http://localhost:4100"),
		TwilioAccountSID: os.Getenv("TWILIO_ACCOUNT_SID"),
		TwilioAuthToken:  os.Getenv("TWILIO_AUTH_TOKEN"),
		VonageAPIKey:     os.Getenv("VONAGE_API_KEY"),
		VonageAPISecret:  os.Getenv("VONAGE_API_SECRET"),
		TelnyxAPIKey:     os.Getenv("TELNYX_API_KEY"),
		VonageAppID:      os.Getenv("VONAGE_APPLICATION_ID"),
		TelnyxConnection: os.Getenv("TELNYX_CONNECTION_ID"),
		PlivoAuthID:      os.Getenv("PLIVO_AUTH_ID"),
		PlivoAuthToken:   os.Getenv("PLIVO_AUTH_TOKEN"),
		SIPKind:          os.Getenv("SIP_KIND"),
		SIPBaseURL:       os.Getenv("SIP_BASE_URL"),
		SIPUser:          os.Getenv("SIP_USER"),
		SIPPass:          os.Getenv("SIP_PASS"),
		SIPContext:       getOr("SIP_CONTEXT", "default"),
		ASRProvider:      getOr("ASR_PROVIDER", "deepgram"),
		DeepgramAPIKey:   os.Getenv("DEEPGRAM_API_KEY"),
		AssemblyAIAPIKey: os.Getenv("ASSEMBLYAI_API_KEY"),
	}
	if cfg.DatabaseURL == "" {
		return nil, fmt.Errorf("DATABASE_URL required")
	}
	if cfg.RabbitMQURL == "" {
		return nil, fmt.Errorf("RABBITMQ_URL required")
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
