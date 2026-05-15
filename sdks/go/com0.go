// Package com0 is the official Go SDK for Com0 — a universal enterprise
// communication platform. The same shape as @com0/sdk (Node) and com0
// (Python): typed client, automatic retries with exponential jitter,
// idempotency keys, structured errors, and webhook signature verification
// (in subpackage com0/webhooks).
//
//	import "github.com/com0/com0-go"
//
//	cli, _ := com0.New(com0.WithAPIKey(os.Getenv("COM0_API_KEY")))
//	msg, err := cli.Messages.Send(ctx, &com0.SendMessageInput{
//	    Channel: com0.ChannelSMS,
//	    To:      "+15555550123",
//	    Body:    map[string]any{"text": "Your code is 421930."},
//	})
package com0

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/rand"
	"net/http"
	"strconv"
	"strings"
	"time"
)

const (
	defaultBaseURL    = "https://api.com0.dev"
	defaultUserAgent  = "com0-go/0.1.0"
	defaultMaxRetries = 3
	defaultRetryBase  = 200 * time.Millisecond
	defaultTimeout    = 60 * time.Second
)

// Channel — every channel the platform supports.
type Channel string

const (
	ChannelEmail     Channel = "EMAIL"
	ChannelSMS       Channel = "SMS"
	ChannelWhatsApp  Channel = "WHATSAPP"
	ChannelRCS       Channel = "RCS"
	ChannelVoice     Channel = "VOICE"
	ChannelPush      Channel = "PUSH"
	ChannelInApp     Channel = "IN_APP"
	ChannelInstagram Channel = "INSTAGRAM"
	ChannelMessenger Channel = "MESSENGER"
	ChannelTelegram  Channel = "TELEGRAM"
	ChannelLine      Channel = "LINE"
	ChannelXDM       Channel = "X_DM"
	ChannelDiscord   Channel = "DISCORD"
	ChannelSlackDM   Channel = "SLACK_DM"
)

// Client is the entry point.
type Client struct {
	apiKey      string
	baseURL     string
	httpClient  *http.Client
	maxRetries  int
	retryBase   time.Duration
	userAgent   string
	idGenerator func() string

	Messages *MessagesResource
	Contacts *ContactsResource
	Agents   *AgentsResource
}

// Option configures a Client.
type Option func(*Client)

func WithAPIKey(k string) Option       { return func(c *Client) { c.apiKey = k } }
func WithBaseURL(u string) Option      { return func(c *Client) { c.baseURL = u } }
func WithHTTPClient(h *http.Client) Option { return func(c *Client) { c.httpClient = h } }
func WithMaxRetries(n int) Option      { return func(c *Client) { c.maxRetries = n } }
func WithUserAgent(s string) Option    { return func(c *Client) { c.userAgent = s } }

// New constructs a Client. Returns an error when the API key is missing
// (set via WithAPIKey or COM0_API_KEY in the env handled by the caller).
func New(opts ...Option) (*Client, error) {
	c := &Client{
		baseURL:    defaultBaseURL,
		httpClient: &http.Client{Timeout: defaultTimeout},
		maxRetries: defaultMaxRetries,
		retryBase:  defaultRetryBase,
		userAgent:  defaultUserAgent,
		idGenerator: func() string { return strconv.FormatInt(time.Now().UnixNano(), 36) },
	}
	for _, o := range opts {
		o(c)
	}
	if c.apiKey == "" {
		return nil, errors.New("com0: missing API key (use com0.WithAPIKey)")
	}
	c.Messages = &MessagesResource{c: c}
	c.Contacts = &ContactsResource{c: c}
	c.Agents = &AgentsResource{c: c}
	return c, nil
}

// ---------------------- request plumbing ---------------------------------------

type requestOpts struct {
	method         string
	path           string
	body           any
	idempotencyKey string
	query          map[string]string
}

func (c *Client) do(ctx context.Context, ro requestOpts, out any) error {
	url := strings.TrimRight(c.baseURL, "/") + "/" + strings.TrimLeft(ro.path, "/")
	if len(ro.query) > 0 {
		var b strings.Builder
		first := true
		for k, v := range ro.query {
			if v == "" {
				continue
			}
			if first {
				b.WriteByte('?')
				first = false
			} else {
				b.WriteByte('&')
			}
			b.WriteString(k)
			b.WriteByte('=')
			b.WriteString(v)
		}
		url += b.String()
	}

	var body []byte
	if ro.body != nil {
		var err error
		body, err = json.Marshal(ro.body)
		if err != nil {
			return fmt.Errorf("com0: marshal body: %w", err)
		}
	}

	var lastErr error
	for attempt := 0; attempt <= c.maxRetries; attempt++ {
		var bodyReader io.Reader
		if body != nil {
			bodyReader = strings.NewReader(string(body))
		}
		req, err := http.NewRequestWithContext(ctx, ro.method, url, bodyReader)
		if err != nil {
			return err
		}
		req.Header.Set("Authorization", "Bearer "+c.apiKey)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json")
		req.Header.Set("User-Agent", c.userAgent)
		req.Header.Set("X-Com0-Client", "com0-go")
		req.Header.Set("X-Request-Id", c.idGenerator())
		if ro.idempotencyKey != "" {
			req.Header.Set("Idempotency-Key", ro.idempotencyKey)
		}

		resp, err := c.httpClient.Do(req)
		if err != nil {
			lastErr = &NetworkError{Err: err}
			if attempt == c.maxRetries {
				return lastErr
			}
		} else {
			func() {
				defer resp.Body.Close()
				respBody, _ := io.ReadAll(resp.Body)
				if resp.StatusCode >= 200 && resp.StatusCode < 300 {
					if out != nil && len(respBody) > 0 {
						if err := json.Unmarshal(respBody, out); err != nil {
							lastErr = fmt.Errorf("com0: decode response: %w", err)
						} else {
							lastErr = nil
						}
					} else {
						lastErr = nil
					}
					return
				}
				lastErr = mapError(resp, respBody)
			}()
			if lastErr == nil {
				return nil
			}
			if !isRetryable(lastErr) || attempt == c.maxRetries {
				return lastErr
			}
		}

		// Backoff with jitter; honour Retry-After when set on a RateLimitError.
		delay := c.backoff(attempt, lastErr)
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(delay):
		}
	}
	return lastErr
}

func (c *Client) backoff(attempt int, last error) time.Duration {
	var rl *RateLimitError
	if errors.As(last, &rl) && rl.RetryAfter > 0 {
		return rl.RetryAfter
	}
	cap := time.Duration(1) << uint(attempt)
	exp := c.retryBase * cap
	if exp > 30*time.Second {
		exp = 30 * time.Second
	}
	return time.Duration(rand.Int63n(int64(exp)))
}

// ---------------------- errors -------------------------------------------------

type Error struct {
	Status    int
	Code      string
	Message   string
	RequestID string
	Raw       []byte
}

func (e *Error) Error() string {
	if e.Code != "" {
		return fmt.Sprintf("com0: %s (%d %s)", e.Message, e.Status, e.Code)
	}
	return fmt.Sprintf("com0: %s (status %d)", e.Message, e.Status)
}

type AuthError struct{ Error }
type ValidationError struct{ Error }
type NotFoundError struct{ Error }
type ServerError struct{ Error }
type NetworkError struct{ Err error }

func (e *NetworkError) Error() string { return "com0: network: " + e.Err.Error() }
func (e *NetworkError) Unwrap() error { return e.Err }

type RateLimitError struct {
	Error
	RetryAfter time.Duration
}

func mapError(resp *http.Response, body []byte) error {
	var doc struct {
		Code    string `json:"code"`
		Message string `json:"message"`
	}
	_ = json.Unmarshal(body, &doc)
	if doc.Message == "" {
		doc.Message = fmt.Sprintf("request failed with status %d", resp.StatusCode)
	}
	base := Error{
		Status:    resp.StatusCode,
		Code:      doc.Code,
		Message:   doc.Message,
		RequestID: resp.Header.Get("X-Request-Id"),
		Raw:       body,
	}
	switch {
	case resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden:
		return &AuthError{Error: base}
	case resp.StatusCode == http.StatusNotFound:
		return &NotFoundError{Error: base}
	case resp.StatusCode == http.StatusBadRequest || resp.StatusCode == http.StatusUnprocessableEntity:
		return &ValidationError{Error: base}
	case resp.StatusCode == http.StatusTooManyRequests:
		var ra time.Duration
		if h := resp.Header.Get("Retry-After"); h != "" {
			if secs, err := strconv.ParseFloat(h, 64); err == nil && secs > 0 {
				ra = time.Duration(secs * float64(time.Second))
			}
		}
		return &RateLimitError{Error: base, RetryAfter: ra}
	case resp.StatusCode >= 500:
		return &ServerError{Error: base}
	}
	return &base
}

func isRetryable(err error) bool {
	var net *NetworkError
	if errors.As(err, &net) {
		return true
	}
	var rl *RateLimitError
	if errors.As(err, &rl) {
		return true
	}
	var srv *ServerError
	if errors.As(err, &srv) {
		return true
	}
	return false
}
