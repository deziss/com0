// Number Manager.
//
// Plan §4.2 + §2 owns phone-number lifecycle across providers:
//
//   • Search   — query providers for available numbers matching a prefix,
//                area code, or capability set.
//   • Purchase — provision a number with the upstream provider, mint a
//                SenderIdentity row, return the address.
//   • Port-in  — accept an LOA + carrier metadata, submit to provider's
//                port API, poll until ACTIVATED.
//   • Port-out — revoke our claim, release to the new carrier.
//   • Suspend  — temporary block (compliance escalation, abuse).
//
//   • Brand    — register a 10DLC brand with TCR (The Campaign Registry)
//                so the tenant can send A2P traffic into US carriers.
//   • Campaign — register one or more campaigns under that brand. Each
//                campaign declares its use-case + sample messages.
//   • Assign   — bind an APPROVED campaign to a SenderIdentity so the
//                SMS dispatcher attaches the campaign id on every send.
//
// Submission is async: TCR + carriers take hours. We POST to the
// provider, persist the PENDING state, and a poll worker pulls updates
// every ~5 minutes. Webhooks from the provider also flip rows in place
// when supported.

package main

import (
	"context"
	"errors"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"go.uber.org/zap"

	"github.com/com0/com0/services/number-manager/internal/config"
	"github.com/com0/com0/services/number-manager/internal/httpapi"
	"github.com/com0/com0/services/number-manager/internal/lifecycle"
	"github.com/com0/com0/services/number-manager/internal/otelboot"
	"github.com/com0/com0/services/number-manager/internal/poller"
	"github.com/com0/com0/services/number-manager/internal/provider"
	"github.com/com0/com0/services/number-manager/internal/store"
	"github.com/com0/com0/services/number-manager/internal/tcr"
)

func main() {
	log, _ := zap.NewProduction()
	defer func() { _ = log.Sync() }()

	cfg, err := config.Load()
	if err != nil {
		log.Fatal("config load failed", zap.Error(err))
	}

	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()

	shutdownOtel, err := otelboot.Init(ctx, cfg)
	if err != nil {
		log.Warn("otel init failed; continuing without tracing", zap.Error(err))
	} else {
		defer func() {
			sCtx, sCancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer sCancel()
			_ = shutdownOtel(sCtx)
		}()
	}

	st, err := store.New(ctx, cfg.PostgresURL)
	if err != nil {
		log.Fatal("postgres connect failed", zap.Error(err))
	}
	defer st.Close()

	// Provider registry — for now Twilio is the only carrier wired in.
	// Plan §4.2 calls for Vonage, MessageBird, Plivo, Sinch, Infobip,
	// Telnyx, Gupshup, MSG91, Kaleyra, Zenvia. Each adds a registry
	// entry in internal/provider/ — the registry pattern stays the same.
	reg := provider.NewRegistry()
	reg.Register(provider.NewTwilio(cfg.TwilioAccountSid, cfg.TwilioAuthToken))

	tcrClient := tcr.New(cfg.TCRAPIBase, cfg.TCRAPIKey)
	mgr := lifecycle.New(st, reg, tcrClient, log)

	// HTTP surface.
	api := httpapi.New(mgr, log)
	srv := &http.Server{
		Addr:              cfg.HTTPAddr,
		Handler:           api.Router(),
		ReadHeaderTimeout: 10 * time.Second,
	}
	go func() {
		log.Info("http listener up", zap.String("addr", cfg.HTTPAddr))
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Error("http listener died", zap.Error(err))
			cancel()
		}
	}()

	// Background poll worker — refreshes TCR + carrier statuses.
	pl := poller.New(mgr, log, cfg.PollInterval)
	go pl.Run(ctx)

	<-ctx.Done()
	log.Info("shutdown signal received")
	shutdownCtx, shutdownCancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer shutdownCancel()
	_ = srv.Shutdown(shutdownCtx)
}
