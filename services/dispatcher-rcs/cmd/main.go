// RCS dispatcher.
//
// RCS (Rich Communication Services) is Google's iMessage equivalent for
// Android — delivers rich cards, carousels, suggested replies/actions
// directly into Google Messages. The plan §4.4 specifies Google RBM as
// the sole adapter (no Apple equivalent exists outside iMessage Business
// Chat, which is a separate channel entirely).
//
// Flow per send:
//   1. Consume `com0.dispatch.rcs` from RabbitMQ.
//   2. Resolve the RBM agent + the recipient handset.
//   3. Probe capability: does this handset support RCS? If no, the
//      conversation engine fans-out a fallback SMS.
//   4. POST to phones:sendMessage (rich card / carousel / suggestions).
//   5. Persist provider_message_id; the inbound-receiver hears delivery
//      receipts via the agent's webhook.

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

	"github.com/com0/com0/services/dispatcher-rcs/internal/adapter"
	"github.com/com0/com0/services/dispatcher-rcs/internal/config"
	"github.com/com0/com0/services/dispatcher-rcs/internal/consumer"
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

	reg := adapter.NewRegistry()
	rbm, err := adapter.NewGoogleRBM(ctx, cfg.RBMAgentID, cfg.RBMCredentialsPath)
	if err != nil {
		log.Warn("RBM init failed; running with no adapters", zap.Error(err))
	} else {
		reg.Register(rbm)
	}

	csm, err := consumer.New(cfg, reg, log)
	if err != nil {
		log.Fatal("consumer init failed", zap.Error(err))
	}
	go func() {
		if err := csm.Run(ctx); err != nil && !errors.Is(err, context.Canceled) {
			log.Error("consumer died", zap.Error(err))
			cancel()
		}
	}()

	// Tiny health server for k8s probes.
	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"ok":true}`))
	})
	srv := &http.Server{Addr: cfg.HTTPAddr, Handler: mux, ReadHeaderTimeout: 10 * time.Second}
	go func() {
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Error("health server died", zap.Error(err))
		}
	}()

	<-ctx.Done()
	shutdownCtx, shutdownCancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer shutdownCancel()
	_ = srv.Shutdown(shutdownCtx)
	_ = csm.Close()
}
