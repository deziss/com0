// inbound-event-consumer — closes the loop on inbound provider events.
//
// Subscribes to com0.inbound.*.v1 Kafka topics. Each event is one of:
//
//   delivery_receipt   — provider says our outbound msg was delivered/read
//   message_received   — a customer wrote in (SMS reply, WhatsApp inbound, …)
//   call_event         — voice call lifecycle
//   bounce / complaint — email or SMS got rejected post-acceptance
//
// For each kind we update Postgres (mark messages as DELIVERED/READ/FAILED,
// insert inbound Message rows, upsert Conversation, append MessageEvent), and
// re-emit a normalized event onto com0.events.message.v1 so the outbound
// webhook pump and dashboard can react.
package main

import (
	"context"
	"errors"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/com0/com0/services/inbound-event-consumer/internal/config"
	"github.com/com0/com0/services/inbound-event-consumer/internal/handler"
	"github.com/com0/com0/services/inbound-event-consumer/internal/kafka"
	"github.com/com0/com0/services/inbound-event-consumer/internal/store"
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

	st, err := store.New(ctx, cfg.DatabaseURL)
	if err != nil {
		logger.Fatal("store", zap.Error(err))
	}
	defer st.Close()

	pub, err := kafka.NewProducer(ctx, cfg.KafkaBrokers, logger)
	if err != nil {
		logger.Fatal("kafka producer", zap.Error(err))
	}
	defer pub.Close()

	h := handler.New(st, pub, logger)

	mux := http.NewServeMux()
	mux.Handle("/metrics", promhttp.Handler())
	mux.HandleFunc("/health", func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("ok"))
	})
	srv := &http.Server{Addr: cfg.MetricsAddr, Handler: mux, ReadHeaderTimeout: 3 * time.Second}
	go func() {
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			logger.Error("metrics", zap.Error(err))
		}
	}()

	c, err := kafka.NewConsumer(ctx, cfg.KafkaBrokers, cfg.GroupID, cfg.Topics, logger)
	if err != nil {
		logger.Fatal("kafka consumer", zap.Error(err))
	}
	defer c.Close()

	logger.Info("inbound-event-consumer starting",
		zap.Strings("topics", cfg.Topics),
		zap.String("group", cfg.GroupID),
	)
	if err := c.Run(ctx, h.Handle); err != nil && !errors.Is(err, context.Canceled) {
		logger.Error("consumer run", zap.Error(err))
	}

	shutdownCtx, cancelShut := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancelShut()
	_ = srv.Shutdown(shutdownCtx)
}
