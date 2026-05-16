package config

import (
	"errors"
	"os"
)

type Config struct {
	HTTPAddr           string
	RabbitURL          string
	QueueName          string
	RBMAgentID         string
	RBMCredentialsPath string // service-account JSON path
}

func Load() (Config, error) {
	c := Config{
		HTTPAddr:           env("HTTP_ADDR", ":8087"),
		RabbitURL:          env("RABBITMQ_URL", "amqp://guest:guest@localhost:5672/"),
		QueueName:          env("RCS_QUEUE", "com0.dispatch.rcs"),
		RBMAgentID:         env("RBM_AGENT_ID", ""),
		RBMCredentialsPath: env("RBM_CREDENTIALS_PATH", ""),
	}
	if c.RBMAgentID == "" && c.RBMCredentialsPath != "" {
		return c, errors.New("RBM_AGENT_ID required when credentials are configured")
	}
	return c, nil
}

func env(key, def string) string {
	if v, ok := os.LookupEnv(key); ok && v != "" {
		return v
	}
	return def
}
