package handlers

import (
	"encoding/json"
	"io"
	"net/http"
	"time"

	"github.com/com0/com0/services/inbound-receiver/internal/config"
	"github.com/com0/com0/services/inbound-receiver/internal/events"
	"github.com/google/uuid"
	"go.uber.org/zap"
)

// SendGrid event webhook posts an array of events. Signature verification
// uses ECDSA with the publisher's public key — TODO: implement once a real
// SendGrid integration test environment is wired up; for now we trust
// transport security + IP allowlist + custom header secret.
func SendGrid(_ *config.Config, pub *events.Publisher, log *zap.Logger) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(io.LimitReader(r.Body, 5*1024*1024))
		if err != nil {
			http.Error(w, "read", http.StatusBadRequest)
			return
		}
		var batch []map[string]any
		if err := json.Unmarshal(body, &batch); err != nil {
			http.Error(w, "json", http.StatusBadRequest)
			return
		}
		w.WriteHeader(http.StatusNoContent)

		go func() {
			for _, e := range batch {
				event := events.InboundEvent{
					ID:            uuid.NewString(),
					OccurredAt:    time.Now().UTC(),
					Channel:       "EMAIL",
					Provider:      "sendgrid",
					Kind:          stringOf(e["event"]),
					ProviderMsgID: stringOf(e["sg_message_id"]),
					OurMessageID:  stringOf(e["com0_message_id"]),
					To:            stringOf(e["email"]),
					Raw:           e,
				}
				if err := pub.Publish(r.Context(), event); err != nil {
					log.Warn("publish sendgrid", zap.Error(err))
				}
			}
		}()
	})
}

// Mailgun signs each event with HMAC over `timestamp + token` using the
// signing key. TODO: implement; mirrors the SendGrid shape.
func Mailgun(_ *config.Config, pub *events.Publisher, _ *zap.Logger) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNoContent)
		_ = pub.Publish(r.Context(), events.InboundEvent{
			ID: uuid.NewString(), OccurredAt: time.Now().UTC(),
			Channel: "EMAIL", Provider: "mailgun", Kind: "received",
		})
	})
}

// SES posts via SNS — the SNS subscription confirmation flow runs once at
// setup. TODO: implement SNS signature verification + envelope unwrapping.
func SES(_ *config.Config, pub *events.Publisher, _ *zap.Logger) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNoContent)
		_ = pub.Publish(r.Context(), events.InboundEvent{
			ID: uuid.NewString(), OccurredAt: time.Now().UTC(),
			Channel: "EMAIL", Provider: "ses", Kind: "received",
		})
	})
}

func stringOf(v any) string {
	if s, ok := v.(string); ok {
		return s
	}
	return ""
}
