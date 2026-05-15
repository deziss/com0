// realtime-hub — Com0 WebSocket / Socket.IO gateway.
//
// Responsibilities:
//   - Accept authenticated WebSocket + Socket.IO connections from dashboard,
//     embed widget, mobile SDKs, and CRM browsers.
//   - Maintain per-room subscriptions (tenant rooms, project rooms,
//     conversation rooms, user inboxes).
//   - Fan out events from Redis pub/sub (cluster-wide) to local clients.
//   - Provide a thin gRPC server other services use to broadcast.
//   - Carry WebRTC signaling for the in-app calling SDK (offer/answer/ICE).
//
// Out of scope: SFU media relay (mediasoup runs in a separate process), TURN
// (coturn), persistent message storage (control-plane).
package main

import (
	"context"
	"errors"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/com0/com0/services/realtime-hub/internal/config"
	"github.com/com0/com0/services/realtime-hub/internal/hub"
	"github.com/com0/com0/services/realtime-hub/internal/redis"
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

	bus, err := redis.NewBus(ctx, cfg.RedisURL, logger)
	if err != nil {
		logger.Fatal("redis bus", zap.Error(err))
	}
	defer bus.Close()

	h := hub.New(bus, logger)
	go h.Run(ctx)

	mux := http.NewServeMux()
	mux.Handle("/metrics", promhttp.Handler())
	mux.HandleFunc("/health", func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("ok"))
	})
	mux.Handle("/ws", h.WebSocketHandler(cfg.JWTSecret))
	mux.Handle("/socket.io/", h.SocketIOHandler(cfg.JWTSecret))
	mux.Handle("/rtc/signal", h.RTCSignalHandler(cfg.JWTSecret))

	srv := &http.Server{
		Addr:              cfg.ListenAddr,
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
	}
	go func() {
		logger.Info("realtime-hub listening", zap.String("addr", cfg.ListenAddr))
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			logger.Fatal("listen", zap.Error(err))
		}
	}()

	<-ctx.Done()
	shutdownCtx, cancelShut := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancelShut()
	_ = srv.Shutdown(shutdownCtx)
	logger.Info("realtime-hub stopped")
}
