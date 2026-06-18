package adapter

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// GupshupAdapter targets the Gupshup SMS API.
// Primary market: India (DLT compliant).
// https://docs.gupshup.io/docs/send-message
type GupshupAdapter struct {
	apiKey  string
	userID  string
	method  string // TRANS | PROMO (DLT type)
	http    *http.Client
}

type GupshupConfig struct {
	APIKey string
	UserID string
	// Method: "TRANS" for transactional, "PROMO" for promotional (DLT India).
	Method string
}

func NewGupshup(cfg GupshupConfig) *GupshupAdapter {
	method := cfg.Method
	if method == "" {
		method = "TRANS"
	}
	return &GupshupAdapter{
		apiKey: cfg.APIKey,
		userID: cfg.UserID,
		method: method,
		http:   &http.Client{Timeout: 30 * time.Second},
	}
}

func (a *GupshupAdapter) Name() string                 { return "gupshup" }
func (a *GupshupAdapter) MaxRPS() int                  { return 30 }
func (a *GupshupAdapter) SupportsCountry(iso2 string) bool { return iso2 == "IN" }

func (a *GupshupAdapter) Send(ctx context.Context, msg *SMSMessage) (*SendResult, error) {
	// Gupshup uses form-encoded POST.
	form := url.Values{}
	form.Set("userid", a.userID)
	form.Set("password", a.apiKey)
	form.Set("method", "SendMessage")
	form.Set("send_to", strings.TrimPrefix(msg.To, "+"))
	form.Set("msg", msg.Body)
	form.Set("msg_type", "TEXT")
	form.Set("auth_scheme", "plain")
	form.Set("v", "1.1")
	form.Set("format", "JSON")
	if msg.From != "" {
		form.Set("principalEntityId", msg.From) // DLT registered principal entity ID
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost,
		"https://api.gupshup.io/sm/api/v1/msg",
		strings.NewReader(form.Encode()))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")

	resp, err := a.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	respBody, _ := io.ReadAll(resp.Body)

	if resp.StatusCode >= 400 {
		if resp.StatusCode < 500 {
			return nil, fmt.Errorf("%w: gupshup %d: %s", ErrPermanent, resp.StatusCode, string(respBody))
		}
		return nil, fmt.Errorf("gupshup %d: %s", resp.StatusCode, string(respBody))
	}
	var parsed struct {
		Response struct {
			ID   string `json:"id"`
			Code string `json:"code"`
		} `json:"response"`
	}
	_ = json.Unmarshal(respBody, &parsed)
	if parsed.Response.Code == "error" {
		return nil, fmt.Errorf("%w: gupshup error: %s", ErrPermanent, string(respBody))
	}
	return &SendResult{ProviderMessageID: parsed.Response.ID, StatusCode: resp.StatusCode, Segments: 1}, nil
}

func (a *GupshupAdapter) IsTransient(err error) bool {
	return err != nil && !isGupshupPermanent(err)
}

func isGupshupPermanent(err error) bool {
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
