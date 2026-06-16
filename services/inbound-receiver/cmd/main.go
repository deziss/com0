// inbound-receiver — single ingress for every provider webhook.
//
// One HTTP server, one route per provider, each route:
//  1. Verifies the provider-specific signature (Twilio, SendGrid, Meta, …)
//  2. Normalizes the payload to a canonical InboundEvent
//  3. Publishes to Kafka topic `com0.inbound.<channel>.v1`
//  4. Returns 2xx as fast as possible (provider retry storms are real)
//
// Downstream conversation/contact/dispatcher services consume from Kafka and
// update Postgres + emit further events.
package main

import (
	"context"
	"errors"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/com0/com0/services/inbound-receiver/internal/config"
	"github.com/com0/com0/services/inbound-receiver/internal/events"
	"github.com/com0/com0/services/inbound-receiver/internal/handlers"
	"github.com/prometheus/client_golang/prometheus/promhttp"
	"go.uber.org/zap"
)

func main() {
	logger, _ := zap.NewProduction()
	defer func() { _ = logger.Sync() }()

	cfg, err := config.Load()
	if err != nil {
		logger.Fatal("config", zap.Error(err))
	}

	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()

	pub, err := events.NewKafkaPublisher(ctx, cfg.KafkaBrokers, logger)
	if err != nil {
		logger.Fatal("kafka", zap.Error(err))
	}
	defer pub.Close()

	mux := http.NewServeMux()
	mux.Handle("/metrics", promhttp.Handler())
	mux.HandleFunc("/health", func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("ok"))
	})

	// Per-provider routes — each ships with its own signature verifier.
	mux.Handle("POST /webhooks/twilio/sms", handlers.Twilio(cfg, pub, logger))
	mux.Handle("POST /webhooks/twilio/voice", handlers.TwilioVoice(cfg, pub, logger))
	mux.Handle("POST /webhooks/twilio/voice/gather", handlers.TwilioVoiceGather(cfg, pub, logger))
	mux.Handle("POST /webhooks/sendgrid", handlers.SendGrid(cfg, pub, logger))
	mux.Handle("POST /webhooks/mailgun", handlers.Mailgun(cfg, pub, logger))
	mux.Handle("POST /webhooks/ses", handlers.SES(cfg, pub, logger))
	mux.Handle("POST /webhooks/meta/whatsapp", handlers.MetaWhatsApp(cfg, pub, logger))
	mux.Handle("GET /webhooks/meta/whatsapp", handlers.MetaWhatsAppVerify(cfg))
	mux.Handle("POST /webhooks/telegram", handlers.Telegram(cfg, pub, logger))
	mux.Handle("POST /webhooks/line", handlers.Line(cfg, pub, logger))

	// Voice IVR ai_agent bridge — Twilio fetches this URL to get the next
	// turn from the AI agent. See ivr.go's `ai_agent` step + handlers/voice_agent.go.
	mux.Handle("POST /v1/voice/agent", handlers.VoiceAgentBridge(cfg, pub, logger))

	srv := &http.Server{
		Addr:              cfg.ListenAddr,
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      30 * time.Second,
	}
	go func() {
		logger.Info("inbound-receiver listening", zap.String("addr", cfg.ListenAddr))
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			logger.Fatal("listen", zap.Error(err))
		}
	}()

	<-ctx.Done()
	shutdownCtx, cancelShut := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancelShut()
	_ = srv.Shutdown(shutdownCtx)
}
