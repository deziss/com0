package handlers

import (
	"net/http"
	"time"

	"github.com/com0/com0/services/inbound-receiver/internal/config"
	"github.com/com0/com0/services/inbound-receiver/internal/events"
	"github.com/com0/com0/services/inbound-receiver/internal/verify"
	"github.com/google/uuid"
	"go.uber.org/zap"
)

// Twilio handles inbound SMS/MMS + delivery receipts.
//
// Twilio posts form-urlencoded payloads. Both inbound messages and
// delivery-status callbacks land here; we discriminate on `MessageStatus`.
func Twilio(cfg *config.Config, pub *events.Publisher, log *zap.Logger) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := verify.Twilio(r, cfg.TwilioAuthToken); err != nil {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		f := r.PostForm
		ev := events.InboundEvent{
			ID:            uuid.NewString(),
			OccurredAt:    time.Now().UTC(),
			Channel:       "SMS",
			Provider:      "twilio",
			ProviderMsgID: f.Get("MessageSid"),
			From:          f.Get("From"),
			To:            f.Get("To"),
			Body:          f.Get("Body"),
			Raw:           formToMap(f),
		}
		if status := f.Get("MessageStatus"); status != "" {
			ev.Kind = "delivery_receipt"
			ev.Raw["status"] = status
		} else {
			ev.Kind = "message_received"
		}
		// Twilio retries until 2xx — answer fast.
		w.WriteHeader(http.StatusNoContent)
		go func() {
			if err := pub.Publish(r.Context(), ev); err != nil {
				log.Warn("publish twilio inbound", zap.Error(err))
			}
		}()
	})
}

func TwilioVoice(cfg *config.Config, pub *events.Publisher, log *zap.Logger) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := verify.Twilio(r, cfg.TwilioAuthToken); err != nil {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		f := r.PostForm
		ev := events.InboundEvent{
			ID:            uuid.NewString(),
			OccurredAt:    time.Now().UTC(),
			Channel:       "VOICE",
			Provider:      "twilio",
			ProviderMsgID: f.Get("CallSid"),
			From:          f.Get("From"),
			To:            f.Get("To"),
			Kind:          "call_event",
			Raw:           formToMap(f),
		}
		// IVR runtime expects TwiML in response — return a minimal "say hello"
		// flow that the dispatcher's IVR engine will replace with the
		// project-configured flow when this handler is wired up to it.
		w.Header().Set("Content-Type", "application/xml")
		_, _ = w.Write([]byte(`<?xml version="1.0" encoding="UTF-8"?><Response><Say>Hello from Com0</Say></Response>`))
		go func() {
			if err := pub.Publish(r.Context(), ev); err != nil {
				log.Warn("publish twilio voice", zap.Error(err))
			}
		}()
	})
}

func formToMap(f map[string][]string) map[string]any {
	out := make(map[string]any, len(f))
	for k, v := range f {
		if len(v) == 1 {
			out[k] = v[0]
		} else {
			out[k] = v
		}
	}
	return out
}
