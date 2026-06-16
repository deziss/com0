package config

import (
	"fmt"
	"os"
)

type Config struct {
	ListenAddr   string
	KafkaBrokers []string
	OTLP         string
	AIPlaneURL   string // base URL of the AI plane — used by the voice agent bridge

	// Control-plane base URL + shared bearer for internal callbacks (IVR TwiML
	// resolution, inbound-observer). The control-plane owns the DB + flow state.
	ControlPlaneURL      string
	InboundCallbackToken string

	// Per-provider verification secrets / tokens.
	TwilioAuthToken   string
	SendGridPublicKey string // ECDSA public key for event-webhook signing
	MailgunSigningKey string
	SESEnvelopeSecret string
	MetaAppSecret     string
	MetaVerifyToken   string
	TelegramBotToken  string
	LineChannelSecret string
	DiscordPublicKey  string
}

func Load() (*Config, error) {
	cfg := &Config{
		ListenAddr:           getOr("INBOUND_LISTEN_ADDR", ":4100"),
		KafkaBrokers:         splitCSV(getOr("KAFKA_BROKERS", "localhost:9092")),
		OTLP:                 getOr("OTEL_EXPORTER_OTLP_ENDPOINT", "localhost:4317"),
		AIPlaneURL:           getOr("AI_PLANE_URL", "http://localhost:5000"),
		ControlPlaneURL:      getOr("CONTROL_PLANE_URL", "http://control-plane:3000"),
		InboundCallbackToken: getOr("INBOUND_CALLBACK_TOKEN", "dev-inbound-callback-token"),
		TwilioAuthToken:      os.Getenv("TWILIO_AUTH_TOKEN"),
		SendGridPublicKey:    os.Getenv("SENDGRID_WEBHOOK_PUBLIC_KEY"),
		MailgunSigningKey:    os.Getenv("MAILGUN_SIGNING_KEY"),
		SESEnvelopeSecret:    os.Getenv("SES_ENVELOPE_SECRET"),
		MetaAppSecret:        os.Getenv("META_APP_SECRET"),
		MetaVerifyToken:      os.Getenv("META_VERIFY_TOKEN"),
		TelegramBotToken:     os.Getenv("TELEGRAM_BOT_TOKEN"),
		LineChannelSecret:    os.Getenv("LINE_CHANNEL_SECRET"),
		DiscordPublicKey:     os.Getenv("DISCORD_PUBLIC_KEY"),
	}
	if len(cfg.KafkaBrokers) == 0 {
		return nil, fmt.Errorf("KAFKA_BROKERS required")
	}
	return cfg, nil
}

func getOr(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}

func splitCSV(s string) []string {
	out := []string{}
	cur := ""
	for _, c := range s {
		if c == ',' {
			if cur != "" {
				out = append(out, cur)
			}
			cur = ""
			continue
		}
		cur += string(c)
	}
	if cur != "" {
		out = append(out, cur)
	}
	return out
}
