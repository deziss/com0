// dns-verifier — periodic DKIM/SPF/DMARC probe.
//
// Walks every PENDING/VERIFYING email-domain SenderIdentity, resolves the
// expected DNS records, and flips status to VERIFIED when all required
// records are present + correct. Idempotent and stateless apart from
// what's persisted in `sender_identities.lifecycle_json`.
//
// Cadence: every 5 minutes by default. Customers add their DNS records
// at unknown times; this is the lazy alternative to forcing them to push
// a "verify now" button. The button still works (POST .../verify) — it
// just calls the same code path.
package main

import (
	"context"
	"errors"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/com0/com0/services/dns-verifier/internal/config"
	"github.com/com0/com0/services/dns-verifier/internal/store"
	"github.com/com0/com0/services/dns-verifier/internal/verify"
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
			logger.Error("metrics server", zap.Error(err))
		}
	}()

	scanner := verify.NewScanner(st, logger, cfg.DKIMPublicKey)

	logger.Info("dns-verifier starting",
		zap.Duration("interval", cfg.ScanInterval),
		zap.Int("batchSize", cfg.BatchSize),
	)

	tick := time.NewTicker(cfg.ScanInterval)
	defer tick.Stop()
	scanner.RunOnce(ctx, cfg.BatchSize)

	for {
		select {
		case <-ctx.Done():
			shutdownCtx, cancelShut := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancelShut()
			_ = srv.Shutdown(shutdownCtx)
			return
		case <-tick.C:
			scanner.RunOnce(ctx, cfg.BatchSize)
		}
	}
}
