package config

import (
	"errors"
	"os"
	"time"
)

type Config struct {
	PostgresURL string
	HTTPAddr    string

	// PollInterval is how often the background worker re-checks TCR +
	// carrier statuses for PENDING brands, campaigns, and ports.
	PollInterval time.Duration

	// TCR (The Campaign Registry). Production points at
	// https://csp-api.campaignregistry.com; sandbox at
	// https://csp-api-sandbox.campaignregistry.com.
	TCRAPIBase string
	TCRAPIKey  string

	// First-class provider creds — extra providers slot in here as we
	// add them; for now only Twilio is wired.
	TwilioAccountSid string
	TwilioAuthToken  string

	OTLPEndpoint string
}

func Load() (Config, error) {
	c := Config{
		PostgresURL:      env("DATABASE_URL", ""),
		HTTPAddr:         env("HTTP_ADDR", ":8086"),
		PollInterval:     envDuration("POLL_INTERVAL", 5*time.Minute),
		TCRAPIBase:       env("TCR_API_BASE", "https://csp-api-sandbox.campaignregistry.com"),
		TCRAPIKey:        env("TCR_API_KEY", ""),
		TwilioAccountSid: env("TWILIO_ACCOUNT_SID", ""),
		TwilioAuthToken:  env("TWILIO_AUTH_TOKEN", ""),
		OTLPEndpoint:     env("OTEL_EXPORTER_OTLP_ENDPOINT", ""),
	}
	if c.PostgresURL == "" {
		return c, errors.New("DATABASE_URL is required")
	}
	return c, nil
}

func env(key, def string) string {
	if v, ok := os.LookupEnv(key); ok && v != "" {
		return v
	}
	return def
}

func envDuration(key string, def time.Duration) time.Duration {
	if v, ok := os.LookupEnv(key); ok && v != "" {
		if d, err := time.ParseDuration(v); err == nil {
			return d
		}
	}
	return def
}
