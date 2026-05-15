// billing-aggregator — daily roll-up of UsageRecord rows into Stripe metered
// usage + Invoice rows.
//
// One process, two cooperating loops:
//
//   1. Aggregate loop: every N seconds, scan unaggregated UsageRecords for
//      tenants whose subscription is active, compute per-(tenant, metric)
//      sums for the prior day, and (a) push them as Stripe metered usage,
//      (b) update aggregated_at on the source rows so they aren't double
//      counted.
//
//   2. Invoice loop: at the end of each subscription period, generate a
//      DRAFT Invoice row with line items pulled from the aggregated rollups,
//      then OPEN it. Stripe webhook flips it PAID once the customer pays.
//
// Both loops are idempotent: running twice in the same window yields no
// extra side effects because aggregated_at is the watermark, and Stripe
// usage records are upserted via deterministic action ids.
package main

import (
	"context"
	"errors"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/com0/com0/services/billing-aggregator/internal/config"
	"github.com/com0/com0/services/billing-aggregator/internal/scheduler"
	"github.com/com0/com0/services/billing-aggregator/internal/store"
	stripeprov "github.com/com0/com0/services/billing-aggregator/internal/stripe"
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

	stripeC := stripeprov.New(cfg.StripeSecretKey, logger)
	sch := scheduler.New(st, stripeC, &scheduler.Options{
		AggregateEvery: cfg.AggregateEvery,
		InvoiceEvery:   cfg.InvoiceEvery,
		Logger:         logger,
	})

	logger.Info("billing-aggregator starting",
		zap.Duration("aggregate", cfg.AggregateEvery),
		zap.Duration("invoice", cfg.InvoiceEvery),
	)
	if err := sch.Run(ctx); err != nil && !errors.Is(err, context.Canceled) {
		logger.Error("scheduler", zap.Error(err))
	}

	shutdownCtx, cancelShut := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancelShut()
	_ = srv.Shutdown(shutdownCtx)
}
