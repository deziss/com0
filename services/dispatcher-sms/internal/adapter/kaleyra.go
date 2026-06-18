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

// KaleyraAdapter targets the Kaleyra SMS API.
// Kaleyra (formerly Solutions Infini) — large India SMS provider.
// https://developers.kaleyra.io/docs/messages-api
type KaleyraAdapter struct {
	sid    string
	apiKey string
	http   *http.Client
}

func NewKaleyra(sid, apiKey string) *KaleyraAdapter {
	return &KaleyraAdapter{
		sid:    sid,
		apiKey: apiKey,
		http:   &http.Client{Timeout: 30 * time.Second},
	}
}

func (a *KaleyraAdapter) Name() string                 { return "kaleyra" }
func (a *KaleyraAdapter) MaxRPS() int                  { return 30 }
func (a *KaleyraAdapter) SupportsCountry(iso2 string) bool {
	// Kaleyra is primarily India + some MENA/US routes.
	return iso2 == "IN" || iso2 == "US" || iso2 == "AE" || iso2 == "SA"
}

func (a *KaleyraAdapter) Send(ctx context.Context, msg *SMSMessage) (*SendResult, error) {
	body := map[string]any{
		"to":      []string{msg.To},
		"from":    msg.From,
		"body":    msg.Body,
		"channel": "sms",
		"tags":    []string{msg.MessageID},
	}
	buf, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	url := fmt.Sprintf("https://api.kaleyra.io/v1/%s/messages", a.sid)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(buf))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("api-key", a.apiKey)

	resp, err := a.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	respBody, _ := io.ReadAll(resp.Body)

	if resp.StatusCode >= 400 {
		if resp.StatusCode < 500 {
			return nil, fmt.Errorf("%w: kaleyra %d: %s", ErrPermanent, resp.StatusCode, string(respBody))
		}
		return nil, fmt.Errorf("kaleyra %d: %s", resp.StatusCode, string(respBody))
	}
	var parsed struct {
		Data []struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	_ = json.Unmarshal(respBody, &parsed)
	id := ""
	if len(parsed.Data) > 0 {
		id = parsed.Data[0].ID
	}
	return &SendResult{ProviderMessageID: id, StatusCode: resp.StatusCode, Segments: 1}, nil
}

func (a *KaleyraAdapter) IsTransient(err error) bool {
	return err != nil && !isKaleyPermanent(err)
}

func isKaleyPermanent(err error) bool {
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
