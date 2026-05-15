// opensearch-ingest — Kafka → OpenSearch projector for the platform's
// message-event stream.
//
// Subscribes to `com0.events.message.v1` and writes each event to two
// indices:
//
//   - com0-message-events-<yyyymm>  — raw events; retention 90d, source of
//                                     truth for the dashboard's Logs page
//                                     full-text search.
//   - com0-messages-<yyyymm>        — denormalized one-row-per-message
//                                     view, updated in place on each event
//                                     (status field tracks the latest
//                                     observed state).
//
// We bulk-index in batches of up to 500 docs / 5MB / 1s — whichever fires
// first — and commit Kafka offsets only after a successful flush, so a
// crash never leaves us with documents that aren't replayable.
package main

import (
	"context"
	"errors"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/com0/com0/services/opensearch-ingest/internal/config"
	"github.com/com0/com0/services/opensearch-ingest/internal/ingest"
	"github.com/com0/com0/services/opensearch-ingest/internal/kafka"
	"github.com/com0/com0/services/opensearch-ingest/internal/opensearch"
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

	osc, err := opensearch.New(cfg.OpenSearchURL, cfg.OpenSearchUser, cfg.OpenSearchPass, logger)
	if err != nil {
		logger.Fatal("opensearch", zap.Error(err))
	}
	if err := osc.EnsureTemplates(ctx); err != nil {
		logger.Fatal("ensure templates", zap.Error(err))
	}

	consumer, err := kafka.NewConsumer(ctx, cfg.KafkaBrokers, cfg.GroupID, cfg.Topics, logger)
	if err != nil {
		logger.Fatal("kafka", zap.Error(err))
	}
	defer consumer.Close()

	mux := http.NewServeMux()
	mux.Handle("/metrics", promhttp.Handler())
	mux.HandleFunc("/health", func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("ok"))
	})
	srv := &http.Server{Addr: cfg.MetricsAddr, Handler: mux, ReadHeaderTimeout: 3 * time.Second}
	go func() {
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			logger.Error("metrics server", zap.Error(err))
		}
	}()

	pipeline := ingest.New(osc, &ingest.Options{
		BatchSize:     cfg.BatchSize,
		BatchBytes:    cfg.BatchBytes,
		FlushInterval: cfg.FlushInterval,
		Logger:        logger,
	})

	logger.Info("opensearch-ingest starting",
		zap.Strings("topics", cfg.Topics),
		zap.String("group", cfg.GroupID),
	)
	if err := consumer.Run(ctx, pipeline.Handle); err != nil && !errors.Is(err, context.Canceled) {
		logger.Error("consumer run", zap.Error(err))
	}

	shutdownCtx, cancelShut := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancelShut()
	_ = srv.Shutdown(shutdownCtx)
}
