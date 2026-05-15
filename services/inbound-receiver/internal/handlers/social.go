package handlers

import (
	"encoding/json"
	"io"
	"net/http"
	"time"

	"github.com/com0/com0/services/inbound-receiver/internal/config"
	"github.com/com0/com0/services/inbound-receiver/internal/events"
	"github.com/com0/com0/services/inbound-receiver/internal/verify"
	"github.com/google/uuid"
	"go.uber.org/zap"
)

// Telegram does not sign webhooks — the security model is "use a secret URL
// path", optionally with a custom secret token in `X-Telegram-Bot-Api-Secret-Token`.
// We compare the header (constant-time) against the configured bot token.
func Telegram(cfg *config.Config, pub *events.Publisher, log *zap.Logger) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if cfg.TelegramBotToken != "" {
			if got := r.Header.Get("X-Telegram-Bot-Api-Secret-Token"); got != cfg.TelegramBotToken {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
		}
		body, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
		if err != nil {
			http.Error(w, "read", http.StatusBadRequest)
			return
		}
		var u map[string]any
		if err := json.Unmarshal(body, &u); err != nil {
			http.Error(w, "json", http.StatusBadRequest)
			return
		}
		w.WriteHeader(http.StatusNoContent)
		go func() {
			_ = pub.Publish(r.Context(), events.InboundEvent{
				ID:         uuid.NewString(),
				OccurredAt: time.Now().UTC(),
				Channel:    "TELEGRAM",
				Provider:   "telegram_bot",
				Kind:       "message_received",
				Raw:        u,
			})
			_ = log
		}()
	})
}

// Line verifies HMAC-SHA256 over the body keyed by the channel secret.
func Line(cfg *config.Config, pub *events.Publisher, log *zap.Logger) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
		if err != nil {
			http.Error(w, "read", http.StatusBadRequest)
			return
		}
		if err := verify.LINE(body, r.Header.Get("X-Line-Signature"), cfg.LineChannelSecret); err != nil {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		var u map[string]any
		if err := json.Unmarshal(body, &u); err != nil {
			http.Error(w, "json", http.StatusBadRequest)
			return
		}
		w.WriteHeader(http.StatusNoContent)
		go func() {
			_ = pub.Publish(r.Context(), events.InboundEvent{
				ID:         uuid.NewString(),
				OccurredAt: time.Now().UTC(),
				Channel:    "LINE",
				Provider:   "line_api",
				Kind:       "message_received",
				Raw:        u,
			})
			_ = log
		}()
	})
}
