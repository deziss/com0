package adapter

// Telnyx Programmable Voice — outbound dial.
//
// Wire: POST https://api.telnyx.com/v2/calls
// Auth: Bearer <api_key>
// Body: { connection_id, to, from, webhook_url, webhook_url_method, answering_machine_detection?, ... }
//
// Telnyx returns a `data.call_control_id` we treat as the provider call
// id. Webhook events post call.initiated / call.answered / call.hangup
// back to inbound-receiver, which translates them to the same
// CallStatus values the Twilio path emits — keeping the rest of the
// stack provider-agnostic.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"time"
)

type TelnyxAdapter struct {
	apiKey       string
	connectionID string // Telnyx "Voice API" connection — owns the FROM number routing
	http         *http.Client
}

func NewTelnyx(apiKey, connectionID string) *TelnyxAdapter {
	return &TelnyxAdapter{
		apiKey:       apiKey,
		connectionID: connectionID,
		http:         &http.Client{Timeout: 30 * time.Second},
	}
}

func (a *TelnyxAdapter) Name() string { return "telnyx_voice" }

func (a *TelnyxAdapter) PlaceCall(ctx context.Context, c *VoiceCall) (*SendResult, error) {
	if c.FlowURL == "" {
		return nil, fmt.Errorf("%w: flow URL required", ErrPermanent)
	}
	body := map[string]any{
		"connection_id":      a.connectionID,
		"to":                 c.To,
		"from":               c.From,
		"webhook_url":        c.FlowURL,
		"webhook_url_method": "POST",
	}
	if c.StatusCallbackURL != "" {
		body["webhook_url"] = c.StatusCallbackURL
		body["client_state"] = encodeClientState(c)
	}
	if c.MachineDetection {
		body["answering_machine_detection"] = "premium"
	}

	payload, _ := json.Marshal(body)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost,
		"https://api.telnyx.com/v2/calls", bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+a.apiKey)
	req.Header.Set("Content-Type", "application/json")

	resp, err := a.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)

	if resp.StatusCode >= 500 || resp.StatusCode == http.StatusTooManyRequests {
		return nil, fmt.Errorf("telnyx transient (%d): %s", resp.StatusCode, raw)
	}
	if resp.StatusCode >= 400 {
		return nil, fmt.Errorf("%w: telnyx rejected (%d): %s", ErrPermanent, resp.StatusCode, raw)
	}

	var parsed struct {
		Data struct {
			CallControlID string `json:"call_control_id"`
		} `json:"data"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return nil, fmt.Errorf("telnyx unparseable response: %w", err)
	}
	return &SendResult{ProviderCallID: parsed.Data.CallControlID, StatusCode: resp.StatusCode}, nil
}

func (a *TelnyxAdapter) IsTransient(err error) bool {
	return err != nil && !errors.Is(err, ErrPermanent)
}

// encodeClientState — Telnyx round-trips an opaque base64 string on every
// webhook for the call. We pack our message id so inbound-receiver can
// route status events without a DB lookup.
func encodeClientState(c *VoiceCall) string {
	doc, _ := json.Marshal(map[string]string{
		"mid": c.MessageID, "tid": c.TenantID, "pid": c.ProjectID,
	})
	out := make([]byte, len(doc)*2)
	n := 0
	const alpha = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
	// Plain base64 — no padding — Telnyx accepts it.
	for i := 0; i < len(doc); i += 3 {
		var b1, b2, b3 byte
		b1 = doc[i]
		if i+1 < len(doc) {
			b2 = doc[i+1]
		}
		if i+2 < len(doc) {
			b3 = doc[i+2]
		}
		out[n] = alpha[b1>>2]
		out[n+1] = alpha[((b1&0x03)<<4)|(b2>>4)]
		out[n+2] = alpha[((b2&0x0f)<<2)|(b3>>6)]
		out[n+3] = alpha[b3&0x3f]
		n += 4
	}
	return string(out[:n])
}
