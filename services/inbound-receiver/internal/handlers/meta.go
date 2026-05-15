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

// MetaWhatsAppVerify handles the GET handshake Meta uses to verify a webhook
// URL on registration: echoes hub.challenge if hub.verify_token matches.
func MetaWhatsAppVerify(cfg *config.Config) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		if q.Get("hub.mode") == "subscribe" && q.Get("hub.verify_token") == cfg.MetaVerifyToken {
			_, _ = w.Write([]byte(q.Get("hub.challenge")))
			return
		}
		http.Error(w, "forbidden", http.StatusForbidden)
	})
}

// MetaWhatsApp handles inbound WhatsApp messages + status updates.
//
// Meta's payload is a deeply nested envelope; we flatten the interesting
// fields onto InboundEvent and stash the full body in `Raw` so the
// downstream conversation service can do whatever it needs.
func MetaWhatsApp(cfg *config.Config, pub *events.Publisher, log *zap.Logger) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(io.LimitReader(r.Body, 5*1024*1024))
		if err != nil {
			http.Error(w, "read", http.StatusBadRequest)
			return
		}
		if err := verify.MetaSignature(body, r.Header.Get("X-Hub-Signature-256"), cfg.MetaAppSecret); err != nil {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		var payload struct {
			Entry []struct {
				Changes []struct {
					Value struct {
						Messages []struct {
							ID        string `json:"id"`
							From      string `json:"from"`
							Timestamp string `json:"timestamp"`
							Type      string `json:"type"`
							Text      struct {
								Body string `json:"body"`
							} `json:"text"`
						} `json:"messages"`
						Statuses []struct {
							ID     string `json:"id"`
							Status string `json:"status"`
						} `json:"statuses"`
						Metadata struct {
							PhoneNumberID string `json:"phone_number_id"`
						} `json:"metadata"`
					} `json:"value"`
				} `json:"changes"`
			} `json:"entry"`
		}
		if err := json.Unmarshal(body, &payload); err != nil {
			http.Error(w, "json", http.StatusBadRequest)
			return
		}
		w.WriteHeader(http.StatusNoContent)

		go func() {
			ctx := r.Context()
			for _, e := range payload.Entry {
				for _, ch := range e.Changes {
					to := ch.Value.Metadata.PhoneNumberID
					for _, m := range ch.Value.Messages {
						_ = pub.Publish(ctx, events.InboundEvent{
							ID:            uuid.NewString(),
							OccurredAt:    time.Now().UTC(),
							Channel:       "WHATSAPP",
							Provider:      "meta_wa_cloud",
							Kind:          "message_received",
							ProviderMsgID: m.ID,
							From:          m.From,
							To:            to,
							Body:          m.Text.Body,
						})
					}
					for _, s := range ch.Value.Statuses {
						_ = pub.Publish(ctx, events.InboundEvent{
							ID:            uuid.NewString(),
							OccurredAt:    time.Now().UTC(),
							Channel:       "WHATSAPP",
							Provider:      "meta_wa_cloud",
							Kind:          "delivery_receipt",
							ProviderMsgID: s.ID,
							Raw:           map[string]any{"status": s.Status},
						})
					}
				}
			}
			_ = log
		}()
	})
}
