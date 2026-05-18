package adapter

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

// ---------------------------------------------------------------------------
// Internal OAuth2 token cache
// ---------------------------------------------------------------------------

type tokenCache struct {
	mu        sync.Mutex
	token     string
	expiresAt time.Time
}

func (c *tokenCache) get() (string, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.token == "" || time.Now().After(c.expiresAt) {
		return "", false
	}
	return c.token, true
}

func (c *tokenCache) set(token string, expiresIn int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	// Apply a 5-minute safety margin so we never use a token right before it expires.
	c.token = token
	c.expiresAt = time.Now().Add(time.Duration(expiresIn)*time.Second - 5*time.Minute)
}

// ---------------------------------------------------------------------------
// HuaweiAdapter
// ---------------------------------------------------------------------------

// HuaweiAdapter implements the Adapter interface for Huawei Push Kit (HMS).
type HuaweiAdapter struct {
	AppID      string
	AppSecret  string
	httpClient *http.Client
	cache      tokenCache
}

// NewHuaweiAdapter returns a ready-to-use HuaweiAdapter.
// The adapter is safe for concurrent use.
func NewHuaweiAdapter(appID, appSecret string) *HuaweiAdapter {
	return &HuaweiAdapter{
		AppID:     appID,
		AppSecret: appSecret,
		httpClient: &http.Client{
			Timeout: 10 * time.Second,
		},
	}
}

// Name returns the canonical adapter name used by the Registry.
func (h *HuaweiAdapter) Name() string { return "huawei" }

// Platforms declares the device platforms this adapter serves.
func (h *HuaweiAdapter) Platforms() []string { return []string{"HUAWEI"} }

// IsTransient reports whether err is a transient (retryable) failure.
// For Huawei, network errors and HTTP 5xx responses are transient.
func (h *HuaweiAdapter) IsTransient(err error) bool {
	var he *huaweiError
	if errors.As(err, &he) {
		// Huawei error codes starting with "8" are service errors; "80000001"
		// is typically a parameter error (permanent). Codes like "81000001"
		// indicate internal server errors (transient).
		return strings.HasPrefix(he.Code, "81")
	}
	// Network-level errors are transient.
	return true
}

// ---------------------------------------------------------------------------
// OAuth2 token fetch
// ---------------------------------------------------------------------------

type huaweiTokenResponse struct {
	AccessToken string `json:"access_token"`
	ExpiresIn   int    `json:"expires_in"`
	TokenType   string `json:"token_type"`
	Error       string `json:"error"`
}

func (h *HuaweiAdapter) fetchAccessToken(ctx context.Context) (string, error) {
	if tok, ok := h.cache.get(); ok {
		return tok, nil
	}

	formData := url.Values{}
	formData.Set("grant_type", "client_credentials")
	formData.Set("client_id", h.AppID)
	formData.Set("client_secret", h.AppSecret)

	req, err := http.NewRequestWithContext(
		ctx,
		http.MethodPost,
		"https://oauth-login.cloud.huawei.com/oauth2/v3/token",
		strings.NewReader(formData.Encode()),
	)
	if err != nil {
		return "", fmt.Errorf("huawei: build token request: %w", err)
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")

	resp, err := h.httpClient.Do(req)
	if err != nil {
		return "", fmt.Errorf("huawei: token request: %w", err)
	}
	defer resp.Body.Close()

	var tr huaweiTokenResponse
	if err := json.NewDecoder(resp.Body).Decode(&tr); err != nil {
		return "", fmt.Errorf("huawei: decode token response: %w", err)
	}
	if tr.Error != "" {
		return "", fmt.Errorf("huawei: token error: %s", tr.Error)
	}
	if tr.AccessToken == "" {
		return "", errors.New("huawei: empty access_token in response")
	}

	h.cache.set(tr.AccessToken, tr.ExpiresIn)
	return tr.AccessToken, nil
}

// ---------------------------------------------------------------------------
// Send
// ---------------------------------------------------------------------------

// huaweiError is a structured Huawei API error carrying the response code.
type huaweiError struct {
	Code    string
	Message string
}

func (e *huaweiError) Error() string {
	return fmt.Sprintf("huawei push error code=%s msg=%s", e.Code, e.Message)
}

// huaweiPushResponse is the top-level response body from the Push Kit API.
type huaweiPushResponse struct {
	Code      string `json:"code"`
	Msg       string `json:"msg"`
	RequestID string `json:"requestId"`
}

// huaweiPushPayload mirrors the Huawei Push Kit v1 message envelope.
type huaweiPushPayload struct {
	ValidateOnly bool             `json:"validate_only"`
	Message      huaweiMessage    `json:"message"`
}

type huaweiMessage struct {
	Notification huaweiNotification `json:"notification"`
	Android      huaweiAndroid      `json:"android"`
	Token        []string           `json:"token"`
	Data         string             `json:"data,omitempty"`
}

type huaweiNotification struct {
	Title string `json:"title"`
	Body  string `json:"body"`
}

type huaweiAndroid struct {
	Notification huaweiAndroidNotification `json:"notification"`
}

type huaweiAndroidNotification struct {
	Image        string `json:"image,omitempty"`
	DefaultSound bool   `json:"default_sound"`
}

// Send delivers a push notification via Huawei Push Kit.
func (h *HuaweiAdapter) Send(ctx context.Context, m *PushMessage) (*SendResult, error) {
	token, err := h.fetchAccessToken(ctx)
	if err != nil {
		return nil, fmt.Errorf("huawei: acquire access token: %w", err)
	}

	// Encode custom data map as a JSON string — Huawei requires the `data`
	// field to be a string, not an object.
	dataStr := ""
	if len(m.Data) > 0 {
		b, err := json.Marshal(m.Data)
		if err != nil {
			return nil, fmt.Errorf("huawei: marshal data field: %w", err)
		}
		dataStr = string(b)
	}

	payload := huaweiPushPayload{
		ValidateOnly: false,
		Message: huaweiMessage{
			Notification: huaweiNotification{
				Title: m.Title,
				Body:  m.Body,
			},
			Android: huaweiAndroid{
				Notification: huaweiAndroidNotification{
					Image:        m.ImageURL,
					DefaultSound: true,
				},
			},
			Token: []string{m.Token},
			Data:  dataStr,
		},
	}

	body, err := json.Marshal(payload)
	if err != nil {
		return nil, fmt.Errorf("huawei: marshal push payload: %w", err)
	}

	endpoint := fmt.Sprintf(
		"https://push-api.cloud.huawei.com/v1/%s/messages:send",
		h.AppID,
	)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, strings.NewReader(string(body)))
	if err != nil {
		return nil, fmt.Errorf("huawei: build push request: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+token)

	resp, err := h.httpClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("huawei: push request: %w", err)
	}
	defer resp.Body.Close()

	var pr huaweiPushResponse
	if err := json.NewDecoder(resp.Body).Decode(&pr); err != nil {
		return nil, fmt.Errorf("huawei: decode push response: %w", err)
	}

	// Huawei uses "80000000" as the success code.
	if pr.Code != "80000000" {
		he := &huaweiError{Code: pr.Code, Message: pr.Msg}
		// "80300007" means the token does not exist / is invalid.
		if pr.Code == "80300007" || pr.Code == "80300008" {
			return &SendResult{
				ProviderMessageID: pr.RequestID,
				StatusCode:        resp.StatusCode,
				TokenInvalid:      true,
			}, fmt.Errorf("%w: %w", ErrTokenInvalid, he)
		}
		return nil, fmt.Errorf("%w: %w", ErrPermanent, he)
	}

	return &SendResult{
		ProviderMessageID: pr.RequestID,
		StatusCode:        resp.StatusCode,
	}, nil
}
