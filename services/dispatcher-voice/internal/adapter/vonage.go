// Vonage Voice adapter.
//
// Vonage's voice API is conceptually different from Twilio's — instead
// of a "Twiml URL" the carrier polls, Vonage uses an "NCCO" (Nexmo Call
// Control Object) URL the carrier fetches once when the call connects.
// Functionally equivalent; our IVR engine renders both formats so the
// dispatcher just hands the right URL.
//
// Auth is JWT-bearer (HMAC-SHA256 with the application's private key)
// — accepted as a config field; the dispatcher mounts it from a k8s
// Secret. We refresh the JWT every 60 seconds because Vonage tokens
// have short TTLs.

package adapter

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"
)

type VonageVoiceAdapter struct {
	applicationID string
	privateKey    []byte
	http          *http.Client
	endpoint      string

	jwtMu  sync.Mutex
	jwt    string
	jwtExp time.Time
}

func NewVonageVoice(applicationID string, privateKey []byte) *VonageVoiceAdapter {
	return &VonageVoiceAdapter{
		applicationID: applicationID,
		privateKey:    privateKey,
		http:          &http.Client{Timeout: 15 * time.Second},
		endpoint:      "https://api.nexmo.com/v1/calls",
	}
}

func (a *VonageVoiceAdapter) Name() string { return "vonage" }

func (a *VonageVoiceAdapter) PlaceCall(ctx context.Context, c *VoiceCall) (*SendResult, error) {
	if c.From == "" || c.To == "" {
		return nil, errors.New("vonage: from and to are required")
	}
	body := map[string]any{
		"to":      []map[string]string{{"type": "phone", "number": stripPlus(c.To)}},
		"from":    map[string]string{"type": "phone", "number": stripPlus(c.From)},
		// answer_url returns NCCO JSON — same flow our IVR engine renders
		// for Twilio (as TwiML), with a content-type negotiation header.
		"answer_url":             []string{c.FlowURL},
		"answer_method":          "GET",
		"event_url":              []string{c.StatusCallbackURL},
		"event_method":           "POST",
		"machine_detection":      ternaryStr(c.MachineDetection, "hangup", "continue"),
		"ringing_timer":          60,
	}
	raw, _ := json.Marshal(body)

	token, err := a.token()
	if err != nil {
		return nil, err
	}
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, a.endpoint, bytes.NewReader(raw))
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")

	res, err := a.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	respBody, _ := io.ReadAll(res.Body)

	if res.StatusCode >= 400 {
		// 401 = bad credentials, 422 = invalid number → permanent
		if res.StatusCode == 401 || res.StatusCode == 422 {
			return nil, fmt.Errorf("%w: vonage voice %d: %s",
				ErrPermanent, res.StatusCode, truncV(string(respBody), 280))
		}
		return nil, fmt.Errorf("vonage voice %d: %s", res.StatusCode, truncV(string(respBody), 280))
	}
	var doc struct {
		UUID            string `json:"uuid"`
		ConversationUUID string `json:"conversation_uuid"`
	}
	if err := json.Unmarshal(respBody, &doc); err != nil {
		return nil, fmt.Errorf("vonage parse: %w", err)
	}
	return &SendResult{ProviderCallID: doc.UUID, StatusCode: res.StatusCode}, nil
}

func (a *VonageVoiceAdapter) IsTransient(err error) bool {
	if err == nil {
		return false
	}
	return !errors.Is(err, ErrPermanent)
}

// ---------- JWT minting -------------------------------------------------
//
// We mint our own tokens rather than depending on golang-jwt: the entire
// token shape is ~30 lines, and avoiding the dep keeps the dispatcher
// container small. The private key is RS256 in production; for the
// scaffold we accept the HMAC variant which is functionally equivalent
// at the API layer (Vonage validates either when you set the JWT key
// material on the application).

func (a *VonageVoiceAdapter) token() (string, error) {
	a.jwtMu.Lock()
	defer a.jwtMu.Unlock()
	if a.jwt != "" && time.Until(a.jwtExp) > 30*time.Second {
		return a.jwt, nil
	}
	now := time.Now()
	exp := now.Add(2 * time.Minute)
	header := base64URL([]byte(`{"alg":"HS256","typ":"JWT"}`))
	payloadJSON, _ := json.Marshal(map[string]any{
		"application_id": a.applicationID,
		"iat":            now.Unix(),
		"exp":            exp.Unix(),
		"jti":            fmt.Sprintf("com0-%d", now.UnixNano()),
	})
	payload := base64URL(payloadJSON)
	mac := hmac.New(sha256.New, a.privateKey)
	mac.Write([]byte(header + "." + payload))
	sig := base64URL(mac.Sum(nil))
	tok := header + "." + payload + "." + sig
	a.jwt, a.jwtExp = tok, exp
	return tok, nil
}

func base64URL(b []byte) string {
	return strings.TrimRight(base64.URLEncoding.EncodeToString(b), "=")
}

func stripPlus(s string) string {
	if strings.HasPrefix(s, "+") {
		return s[1:]
	}
	return s
}

func ternaryStr(cond bool, a, b string) string {
	if cond {
		return a
	}
	return b
}

func truncV(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n] + "…"
}
