package adapter

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"time"
)

// SinchAdapter targets the Sinch SMS API (XMS / REST Messaging).
// https://developers.sinch.com/docs/sms/api-reference/
type SinchAdapter struct {
	servicePlanID string
	apiToken      string
	http          *http.Client
}

func NewSinch(servicePlanID, apiToken string) *SinchAdapter {
	return &SinchAdapter{
		servicePlanID: servicePlanID,
		apiToken:      apiToken,
		http:          &http.Client{Timeout: 30 * time.Second},
	}
}

func (a *SinchAdapter) Name() string                 { return "sinch" }
func (a *SinchAdapter) MaxRPS() int                  { return 100 }
func (a *SinchAdapter) SupportsCountry(_ string) bool { return true }

func (a *SinchAdapter) Send(ctx context.Context, msg *SMSMessage) (*SendResult, error) {
	body := map[string]any{
		"from":    msg.From,
		"to":      []string{msg.To},
		"body":    msg.Body,
		"client_reference": msg.MessageID,
	}
	buf, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	url := fmt.Sprintf("https://us.sms.api.sinch.com/xms/v1/%s/batches", a.servicePlanID)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(buf))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+a.apiToken)

	resp, err := a.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	respBody, _ := io.ReadAll(resp.Body)

	if resp.StatusCode >= 400 {
		if resp.StatusCode < 500 {
			return nil, fmt.Errorf("%w: sinch %d: %s", ErrPermanent, resp.StatusCode, string(respBody))
		}
		return nil, fmt.Errorf("sinch %d: %s", resp.StatusCode, string(respBody))
	}
	var parsed struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(respBody, &parsed)
	return &SendResult{ProviderMessageID: parsed.ID, StatusCode: resp.StatusCode, Segments: 1}, nil
}

func (a *SinchAdapter) IsTransient(err error) bool {
	return err != nil && !isSinchPermanent(err)
}

func isSinchPermanent(err error) bool {
	if err == nil {
		return false
	}
	for e := err; e != nil; {
		if e == ErrPermanent {
			return true
		}
		u, ok := e.(interface{ Unwrap() error })
		if !ok {
			return false
		}
		e = u.Unwrap()
	}
	return false
}
