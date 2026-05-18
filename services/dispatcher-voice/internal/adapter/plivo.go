package adapter

// Plivo Voice — outbound dial via the Call API.
//
// Wire: POST https://api.plivo.com/v1/Account/<auth_id>/Call/
// Auth: HTTP basic (auth_id : auth_token)
// Body: { from, to, answer_url, answer_method, hangup_url?, status_callback?, machine_detection? }
//
// Plivo returns `request_uuid` synchronously and the actual CallUUID on
// the first callback; we surface the request_uuid as ProviderCallID and
// inbound-receiver upgrades it to CallUUID when the answer-webhook fires.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"time"
)

type PlivoAdapter struct {
	authID    string
	authToken string
	http      *http.Client
}

func NewPlivo(authID, authToken string) *PlivoAdapter {
	return &PlivoAdapter{
		authID:    authID,
		authToken: authToken,
		http:      &http.Client{Timeout: 30 * time.Second},
	}
}

func (a *PlivoAdapter) Name() string { return "plivo_voice" }

func (a *PlivoAdapter) PlaceCall(ctx context.Context, c *VoiceCall) (*SendResult, error) {
	if c.FlowURL == "" {
		return nil, fmt.Errorf("%w: flow URL required", ErrPermanent)
	}
	body := map[string]any{
		"from":          c.From,
		"to":            c.To,
		"answer_url":    c.FlowURL,
		"answer_method": "POST",
	}
	if c.StatusCallbackURL != "" {
		body["hangup_url"] = c.StatusCallbackURL
		body["hangup_method"] = "POST"
	}
	if c.MachineDetection {
		body["machine_detection"] = "true"
		body["machine_detection_time"] = "5000"
	}

	endpoint := fmt.Sprintf(
		"https://api.plivo.com/v1/Account/%s/Call/",
		url.PathEscape(a.authID),
	)
	payload, _ := json.Marshal(body)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	req.SetBasicAuth(a.authID, a.authToken)
	req.Header.Set("Content-Type", "application/json")

	resp, err := a.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)

	if resp.StatusCode >= 500 || resp.StatusCode == http.StatusTooManyRequests {
		return nil, fmt.Errorf("plivo transient (%d): %s", resp.StatusCode, raw)
	}
	if resp.StatusCode >= 400 {
		return nil, fmt.Errorf("%w: plivo rejected (%d): %s", ErrPermanent, resp.StatusCode, raw)
	}

	var parsed struct {
		RequestUUID string `json:"request_uuid"`
		APIID       string `json:"api_id"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return nil, fmt.Errorf("plivo unparseable response: %w", err)
	}
	return &SendResult{ProviderCallID: parsed.RequestUUID, StatusCode: resp.StatusCode}, nil
}

func (a *PlivoAdapter) IsTransient(err error) bool {
	return err != nil && !errors.Is(err, ErrPermanent)
}
