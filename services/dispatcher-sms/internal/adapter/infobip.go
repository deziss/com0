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

// InfobipAdapter targets the Infobip SMS API v2.
// https://www.infobip.com/docs/api/channels/sms
//
// Infobip assigns a per-account base URL like `<account-id>.api.infobip.com`.
type InfobipAdapter struct {
	baseURL string
	apiKey  string
	http    *http.Client
}

func NewInfobip(baseURL, apiKey string) *InfobipAdapter {
	return &InfobipAdapter{
		baseURL: baseURL,
		apiKey:  apiKey,
		http:    &http.Client{Timeout: 30 * time.Second},
	}
}

func (a *InfobipAdapter) Name() string                 { return "infobip" }
func (a *InfobipAdapter) MaxRPS() int                  { return 100 }
func (a *InfobipAdapter) SupportsCountry(_ string) bool { return true }

func (a *InfobipAdapter) Send(ctx context.Context, msg *SMSMessage) (*SendResult, error) {
	type ibMsg struct {
		From         string   `json:"from"`
		Destinations []map[string]string `json:"destinations"`
		Text         string   `json:"text"`
		NotifyURL    string   `json:"notifyUrl,omitempty"`
		CallbackData string   `json:"callbackData,omitempty"`
	}
	type ibBody struct {
		Messages []ibMsg `json:"messages"`
	}
	body := ibBody{
		Messages: []ibMsg{{
			From:         msg.From,
			Destinations: []map[string]string{{"to": msg.To}},
			Text:         msg.Body,
			CallbackData: msg.MessageID,
		}},
	}
	buf, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	url := a.baseURL + "/sms/2/text/advanced"
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(buf))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "App "+a.apiKey)

	resp, err := a.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	respBody, _ := io.ReadAll(resp.Body)

	if resp.StatusCode >= 400 {
		if resp.StatusCode < 500 {
			return nil, fmt.Errorf("%w: infobip %d: %s", ErrPermanent, resp.StatusCode, string(respBody))
		}
		return nil, fmt.Errorf("infobip %d: %s", resp.StatusCode, string(respBody))
	}
	var parsed struct {
		Messages []struct {
			MessageID string `json:"messageId"`
			Status    struct{ GroupName string `json:"groupName"` } `json:"status"`
		} `json:"messages"`
	}
	_ = json.Unmarshal(respBody, &parsed)
	id := ""
	if len(parsed.Messages) > 0 {
		id = parsed.Messages[0].MessageID
	}
	return &SendResult{ProviderMessageID: id, StatusCode: resp.StatusCode, Segments: 1}, nil
}

func (a *InfobipAdapter) IsTransient(err error) bool {
	return err != nil && !isInfobipPermanent(err)
}

func isInfobipPermanent(err error) bool {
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
