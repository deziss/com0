package handlers

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"time"

	"github.com/com0/com0/services/inbound-receiver/internal/config"
	"go.uber.org/zap"
)

// IVR TwiML proxy.
//
// Twilio fetches the inbound-receiver edge for voice; flow resolution + session
// state live in the control-plane (it owns the DB). These handlers forward the
// per-call params to the control-plane internal voice-TwiML endpoints and write
// the returned TwiML back to Twilio verbatim.
//
//   POST /webhooks/twilio/voice         → control-plane /internal/voice/twiml/start
//   POST /webhooks/twilio/voice/gather  → control-plane /internal/voice/twiml/gather
//
// The <Gather action> URLs the control-plane emits point at the gather route on
// this same edge (COM0_VOICE_PUBLIC_BASE_URL on the control-plane side).

var ivrHTTPClient = &http.Client{Timeout: 8 * time.Second}

// proxyTwiml POSTs a JSON body to a control-plane voice endpoint and returns the
// TwiML string. On any failure it returns a safe fallback so the caller never
// leaves Twilio without valid TwiML.
func proxyTwiml(ctx context.Context, cfg *config.Config, path string, body map[string]string, log *zap.Logger) string {
	const fallback = `<?xml version="1.0" encoding="UTF-8"?><Response><Say>Sorry, we are unable to take your call right now. Please try again later.</Say><Hangup/></Response>`

	buf, _ := json.Marshal(body)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, cfg.ControlPlaneURL+path, bytes.NewReader(buf))
	if err != nil {
		log.Warn("ivr proxy build request", zap.Error(err))
		return fallback
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+cfg.InboundCallbackToken)

	resp, err := ivrHTTPClient.Do(req)
	if err != nil {
		log.Warn("ivr proxy control-plane unreachable", zap.String("path", path), zap.Error(err))
		return fallback
	}
	defer resp.Body.Close()
	out, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK || len(out) == 0 {
		log.Warn("ivr proxy non-200", zap.String("path", path), zap.Int("status", resp.StatusCode))
		return fallback
	}
	return string(out)
}
