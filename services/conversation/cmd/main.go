// Conversation service.
//
// Three responsibilities the plan §3 + §4.7 calls out:
//
//   1. Threading — given an inbound message, attach it to the right
//      conversation. We match on (project, contact, channel) within
//      a configurable thread-reset window. Cross-channel threading is
//      opt-in per project — most operators want SMS and email to be
//      separate threads, but a minority want a unified view.
//
//   2. Deduplication — providers retry webhooks. The conversation
//      service is the choke point that drops duplicates by
//      (provider, provider_message_id) before they pollute the
//      conversation_messages junction table.
//
//   3. Idempotency — outbound sends carry an Idempotency-Key. We
//      cache (tenant, project, key) → response for 24h in Redis so a
//      retry returns the original result.
//
// The service consumes `com0.events.message.*` from RabbitMQ and writes
// to Postgres (conversations + conversation_messages junction). Idempotency
// lookups are HTTP — the control-plane gateway hits this service before
// it enqueues a send.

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

	"github.com/com0/com0/services/conversation/internal/config"
	"github.com/com0/com0/services/conversation/internal/consumer"
	"github.com/com0/com0/services/conversation/internal/dedup"
	"github.com/com0/com0/services/conversation/internal/httpapi"
	"github.com/com0/com0/services/conversation/internal/otelboot"
	"github.com/com0/com0/services/conversation/internal/store"
	"github.com/com0/com0/services/conversation/internal/threader"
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

	dd, err := dedup.New(ctx, cfg.RedisURL)
	if err != nil {
		log.Fatal("redis connect failed", zap.Error(err))
	}
	defer dd.Close()

	th := threader.New(st, dd, log)

	// HTTP surface (idempotency lookups + admin).
	api := httpapi.New(th, dd, st, log)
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

	// RabbitMQ consumer (the hot path).
	csm, err := consumer.New(cfg, th, log)
	if err != nil {
		log.Fatal("rabbit init failed", zap.Error(err))
	}
	go func() {
		if err := csm.Run(ctx); err != nil && !errors.Is(err, context.Canceled) {
			log.Error("consumer died", zap.Error(err))
			cancel()
		}
	}()

	<-ctx.Done()
	log.Info("shutdown signal received")
	shutdownCtx, shutdownCancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer shutdownCancel()
	_ = srv.Shutdown(shutdownCtx)
	_ = csm.Close()
}
