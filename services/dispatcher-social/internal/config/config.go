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
	Concurrency  int
	MetricsAddr  string

	TelegramBotToken string
	LineChannelToken string
	IGAccessToken    string
	IGPageID         string
	MessengerToken   string
	DiscordBotToken  string
	SlackBotToken    string
	XBearerToken     string
}

func Load() (*Config, error) {
	cfg := &Config{
		DatabaseURL:      os.Getenv("DATABASE_URL"),
		RabbitMQURL:      os.Getenv("RABBITMQ_URL"),
		KafkaBrokers:     getOr("KAFKA_BROKERS", "localhost:9092"),
		Queue:            getOr("DISPATCHER_QUEUE", "com0.dispatch.social"),
		DLQ:              getOr("DISPATCHER_DLQ", "com0.dispatch.social.dlq"),
		Exchange:         getOr("DISPATCHER_EXCHANGE", "com0.dispatch"),
		Concurrency:      getInt("DISPATCHER_CONCURRENCY", 16),
		MetricsAddr:      getOr("DISPATCHER_METRICS_ADDR", ":9106"),
		TelegramBotToken: os.Getenv("TELEGRAM_BOT_TOKEN"),
		LineChannelToken: os.Getenv("LINE_CHANNEL_ACCESS_TOKEN"),
		IGAccessToken:    os.Getenv("IG_ACCESS_TOKEN"),
		IGPageID:         os.Getenv("IG_PAGE_ID"),
		MessengerToken:   os.Getenv("FB_PAGE_ACCESS_TOKEN"),
		DiscordBotToken:  os.Getenv("DISCORD_BOT_TOKEN"),
		SlackBotToken:    os.Getenv("SLACK_BOT_TOKEN"),
		XBearerToken:     os.Getenv("X_BEARER_TOKEN"),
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
