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

// PlivoAdapter targets the Plivo SMS REST API.
// https://www.plivo.com/docs/sms/api/message/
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

func (a *PlivoAdapter) Name() string                 { return "plivo" }
func (a *PlivoAdapter) MaxRPS() int                  { return 50 }
func (a *PlivoAdapter) SupportsCountry(_ string) bool { return true }

func (a *PlivoAdapter) Send(ctx context.Context, msg *SMSMessage) (*SendResult, error) {
	body := map[string]any{
		"src":  msg.From,
		"dst":  msg.To,
		"text": msg.Body,
		"url":  "", // delivery receipt callback; wired in production via config
	}
	if len(msg.MediaURLs) > 0 {
		body["media_urls"] = msg.MediaURLs
		body["type"] = "mms"
	}
	buf, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	url := fmt.Sprintf("https://api.plivo.com/v1/Account/%s/Message/", a.authID)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(buf))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.SetBasicAuth(a.authID, a.authToken)

	resp, err := a.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	respBody, _ := io.ReadAll(resp.Body)

	if resp.StatusCode >= 400 {
		if resp.StatusCode < 500 {
			return nil, fmt.Errorf("%w: plivo %d: %s", ErrPermanent, resp.StatusCode, string(respBody))
		}
		return nil, fmt.Errorf("plivo %d: %s", resp.StatusCode, string(respBody))
	}
	var parsed struct {
		MessageUUID []string `json:"message_uuid"`
	}
	_ = json.Unmarshal(respBody, &parsed)
	id := ""
	if len(parsed.MessageUUID) > 0 {
		id = parsed.MessageUUID[0]
	}
	return &SendResult{ProviderMessageID: id, StatusCode: resp.StatusCode, Segments: 1}, nil
}

func (a *PlivoAdapter) IsTransient(err error) bool {
	return err != nil && !isPlivoPermanent(err)
}

func isPlivoPermanent(err error) bool {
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
