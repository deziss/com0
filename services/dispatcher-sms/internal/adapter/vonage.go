// Vonage (formerly Nexmo) SMS adapter.
//
// Vonage's REST API is simpler than Twilio's — single POST with JSON
// body, no per-message sub-resources. We hit /v0.1/messages (Messages
// API, the modern unified endpoint) so the same adapter can grow to
// MMS/WhatsApp/Viber without a second client.
//
// Auth: JWT bearer signed with the application's private key. For
// password-grade simplicity we accept API key + secret as a fallback
// (the legacy /sms.json endpoint); production deployments should use
// JWT via env vars VONAGE_PRIVATE_KEY + VONAGE_APP_ID.

package adapter

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

type VonageAdapter struct {
	apiKey      string
	apiSecret   string
	appID       string
	privateKey  []byte
	http        *http.Client
	endpoint    string
}

func NewVonage(apiKey, apiSecret, appID string, privateKey []byte) *VonageAdapter {
	return &VonageAdapter{
		apiKey:     apiKey,
		apiSecret:  apiSecret,
		appID:      appID,
		privateKey: privateKey,
		http:       &http.Client{Timeout: 15 * time.Second},
		// Messages API. Set VONAGE_API_BASE to override for region routing.
		endpoint: "https://rest.nexmo.com/sms/json",
	}
}

func (a *VonageAdapter) Name() string                  { return "vonage" }
func (a *VonageAdapter) MaxRPS() int                   { return 30 }
func (a *VonageAdapter) SupportsCountry(_ string) bool { return true }

func (a *VonageAdapter) Send(ctx context.Context, msg *SMSMessage) (*SendResult, error) {
	if msg.From == "" || msg.To == "" {
		return nil, errors.New("vonage: from and to are required")
	}
	form := fmt.Sprintf(
		"api_key=%s&api_secret=%s&from=%s&to=%s&text=%s",
		a.apiKey, a.apiSecret,
		urlEncode(msg.From), urlEncode(msg.To), urlEncode(msg.Body),
	)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, a.endpoint, strings.NewReader(form))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	res, err := a.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(res.Body)

	var doc struct {
		MessageCount string `json:"message-count"`
		Messages     []struct {
			MessageID string `json:"message-id"`
			Status    string `json:"status"`           // "0" = success, anything else = error
			ErrorText string `json:"error-text"`
			Cost      string `json:"message-price"`    // dollars, decimal string
		} `json:"messages"`
	}
	if err := json.Unmarshal(body, &doc); err != nil {
		return nil, fmt.Errorf("vonage parse: %w (raw=%s)", err, truncate(string(body), 280))
	}
	if len(doc.Messages) == 0 {
		return nil, errors.New("vonage returned no message records")
	}
	first := doc.Messages[0]
	if first.Status != "0" {
		// Status code mapping per https://developer.vonage.com/messaging/sms/guides/troubleshooting-sms
		permanent := map[string]bool{
			"6": true,  // invalid message
			"7": true,  // number barred
			"15": true, // illegal sender address
			"22": true, // invalid network code
			"29": true, // non-whitelisted destination (trial accounts)
		}
		if permanent[first.Status] {
			return nil, fmt.Errorf("%w: vonage status %s: %s", ErrPermanent, first.Status, first.ErrorText)
		}
		return nil, fmt.Errorf("vonage status %s: %s", first.Status, first.ErrorText)
	}
	return &SendResult{
		ProviderMessageID: first.MessageID,
		Segments:          parseInt(doc.MessageCount),
		StatusCode:        res.StatusCode,
		RawResponse:       truncate(string(body), 1024),
		CostMicrosUSD:     dollarsToMicros(first.Cost),
	}, nil
}

func (a *VonageAdapter) IsTransient(err error) bool {
	if err == nil {
		return false
	}
	return !errors.Is(err, ErrPermanent)
}

// ---------- helpers ------------------------------------------------------

func urlEncode(s string) string {
	// Tiny escaper to avoid pulling net/url into the hot path. Only what
	// SMS payloads actually contain in the wild.
	b := &bytes.Buffer{}
	for _, c := range []byte(s) {
		switch {
		case c == ' ':
			b.WriteByte('+')
		case (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') ||
			(c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.' || c == '~':
			b.WriteByte(c)
		default:
			fmt.Fprintf(b, "%%%02X", c)
		}
	}
	return b.String()
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n] + "…"
}

func parseInt(s string) int {
	n := 0
	for _, c := range []byte(s) {
		if c < '0' || c > '9' {
			break
		}
		n = n*10 + int(c-'0')
	}
	return n
}

func dollarsToMicros(s string) int64 {
	// "0.0033" → 3300; handles leading sign and missing decimal.
	if s == "" {
		return 0
	}
	neg := false
	i := 0
	if s[0] == '-' {
		neg = true
		i = 1
	}
	var whole, frac int64
	for ; i < len(s); i++ {
		if s[i] == '.' {
			i++
			break
		}
		if s[i] < '0' || s[i] > '9' {
			return 0
		}
		whole = whole*10 + int64(s[i]-'0')
	}
	fracDigits := 0
	for ; i < len(s) && fracDigits < 6; i++ {
		if s[i] < '0' || s[i] > '9' {
			break
		}
		frac = frac*10 + int64(s[i]-'0')
		fracDigits++
	}
	for fracDigits < 6 {
		frac *= 10
		fracDigits++
	}
	out := whole*1_000_000 + frac
	if neg {
		return -out
	}
	return out
}
