// webhook-pump — drains the `webhook_deliveries` table and POSTs each event
// to the customer's configured endpoint with HMAC signing + replay-safe
// timestamp + retry-with-backoff. On consecutive failures the parent
// Webhook circuit-breaks for a cool-down window.
//
// Designed to run with N replicas — each pod claims a row via
// `SELECT FOR UPDATE SKIP LOCKED` so multiple pods can drain in parallel
// without coordinating.
package main

import (
	"context"
	"errors"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/com0/com0/services/webhook-pump/internal/config"
	"github.com/com0/com0/services/webhook-pump/internal/delivery"
	"github.com/com0/com0/services/webhook-pump/internal/store"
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

	// Health/metrics server.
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

	pump := delivery.NewPump(st, &delivery.Options{
		Concurrency:        cfg.Concurrency,
		ClaimBatchSize:     cfg.ClaimBatchSize,
		PollInterval:       cfg.PollInterval,
		HTTPTimeout:        cfg.HTTPTimeout,
		MaxAttempts:        cfg.MaxAttempts,
		Logger:             logger,
	})

	logger.Info("webhook-pump starting",
		zap.Int("concurrency", cfg.Concurrency),
		zap.String("metrics", cfg.MetricsAddr),
	)
	if err := pump.Run(ctx); err != nil && !errors.Is(err, context.Canceled) {
		logger.Error("pump run", zap.Error(err))
	}

	shutdownCtx, cancelShut := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancelShut()
	_ = srv.Shutdown(shutdownCtx)
}
