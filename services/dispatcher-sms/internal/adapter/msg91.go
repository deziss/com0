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

// MSG91Adapter targets the MSG91 SMS API (India, DLT compliant).
// https://help.msg91.com/article/how-to-use-msg91-sms-api
//
// MSG91 uses a "flow"-based template system for DLT. In send mode we use the
// older /sms endpoint which accepts raw text + DLT header; production
// deployments should migrate to Flow IDs once templates are registered.
type MSG91Adapter struct {
	authKey  string
	senderID string
	route    string // 4 = transactional, 1 = promotional
	http     *http.Client
}

type MSG91Config struct {
	AuthKey  string
	SenderID string
	// Route: "4" (transactional, default) or "1" (promotional).
	Route string
}

func NewMSG91(cfg MSG91Config) *MSG91Adapter {
	route := cfg.Route
	if route == "" {
		route = "4"
	}
	return &MSG91Adapter{
		authKey:  cfg.AuthKey,
		senderID: cfg.SenderID,
		route:    route,
		http:     &http.Client{Timeout: 30 * time.Second},
	}
}

func (a *MSG91Adapter) Name() string                 { return "msg91" }
func (a *MSG91Adapter) MaxRPS() int                  { return 30 }
func (a *MSG91Adapter) SupportsCountry(iso2 string) bool { return iso2 == "IN" }

func (a *MSG91Adapter) Send(ctx context.Context, msg *SMSMessage) (*SendResult, error) {
	type m91Rcpt struct {
		Mobiles string `json:"mobiles"`
		Message string `json:"message"`
	}
	type m91Body struct {
		Senderid  string    `json:"sender"`
		Route     string    `json:"route"`
		Country   string    `json:"country"`
		SMS       []m91Rcpt `json:"sms"`
	}
	body := m91Body{
		Senderid: a.senderID,
		Route:    a.route,
		Country:  "91",
		SMS: []m91Rcpt{{
			Mobiles: msg.To,
			Message: msg.Body,
		}},
	}
	buf, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost,
		"https://api.msg91.com/api/v5/sms",
		bytes.NewReader(buf))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("authkey", a.authKey)

	resp, err := a.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	respBody, _ := io.ReadAll(resp.Body)

	if resp.StatusCode >= 400 {
		if resp.StatusCode < 500 {
			return nil, fmt.Errorf("%w: msg91 %d: %s", ErrPermanent, resp.StatusCode, string(respBody))
		}
		return nil, fmt.Errorf("msg91 %d: %s", resp.StatusCode, string(respBody))
	}
	var parsed struct {
		Type    string `json:"type"`
		Message string `json:"message"`
	}
	_ = json.Unmarshal(respBody, &parsed)
	if parsed.Type == "error" {
		return nil, fmt.Errorf("%w: msg91 error: %s", ErrPermanent, parsed.Message)
	}
	return &SendResult{ProviderMessageID: parsed.Message, StatusCode: resp.StatusCode, Segments: 1}, nil
}

func (a *MSG91Adapter) IsTransient(err error) bool {
	return err != nil && !isMSG91Permanent(err)
}

func isMSG91Permanent(err error) bool {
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
