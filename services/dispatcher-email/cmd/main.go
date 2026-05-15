// dispatcher-email — consumes com0.dispatch.email from RabbitMQ, renders the
// email payload, picks a provider, and sends. Updates Postgres + emits Kafka
// status events. Template for every other channel dispatcher (clone + adapt
// the adapter package).
package main

import (
	"context"
	"errors"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/com0/com0/services/dispatcher-email/internal/config"
	"github.com/com0/com0/services/dispatcher-email/internal/consumer"
	"github.com/com0/com0/services/dispatcher-email/internal/otel"
	"github.com/prometheus/client_golang/prometheus/promhttp"
	"go.uber.org/zap"
)

func main() {
	logger, _ := zap.NewProduction()
	defer func() { _ = logger.Sync() }()

	cfg, err := config.Load()
	if err != nil {
		logger.Fatal("config load", zap.Error(err))
	}

	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()

	shutdownTracer, err := otel.Setup(ctx, cfg.OTLPEndpoint, "com0-dispatcher-email")
	if err != nil {
		logger.Fatal("otel setup", zap.Error(err))
	}
	defer func() {
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = shutdownTracer(shutdownCtx)
	}()

	// Prometheus + health endpoint.
	mux := http.NewServeMux()
	mux.Handle("/metrics", promhttp.Handler())
	mux.HandleFunc("/health", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	})
	srv := &http.Server{Addr: cfg.MetricsAddr, Handler: mux, ReadHeaderTimeout: 3 * time.Second}
	go func() {
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			logger.Error("metrics server", zap.Error(err))
		}
	}()

	c, err := consumer.New(ctx, cfg, logger)
	if err != nil {
		logger.Fatal("consumer init", zap.Error(err))
	}

	logger.Info("dispatcher-email starting",
		zap.String("queue", cfg.Queue),
		zap.Int("concurrency", cfg.Concurrency),
		zap.String("metrics", cfg.MetricsAddr),
	)

	if err := c.Run(ctx); err != nil && !errors.Is(err, context.Canceled) {
		logger.Error("consumer run", zap.Error(err))
	}

	shutdownCtx, cancelShut := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancelShut()
	_ = srv.Shutdown(shutdownCtx)
	logger.Info("dispatcher-email stopped")
}
