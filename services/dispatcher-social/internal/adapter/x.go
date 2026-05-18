package adapter

// X (Twitter) Direct Messages adapter.
//
// X DMs use OAuth 2.0 Bearer tokens against `POST /2/dm_conversations/with/{participant_id}/messages`.
// The endpoint accepts `{text, attachments?}` and returns a `data.dm_event_id`
// that becomes our provider message id for delivery-receipt correlation.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

type XDMAdapter struct {
	token string
	http  *http.Client
}

func NewX(token string) *XDMAdapter {
	return &XDMAdapter{
		token: token,
		http:  &http.Client{Timeout: 30 * time.Second},
	}
}

func (a *XDMAdapter) Channel() string { return "X_DM" }

func (a *XDMAdapter) Send(ctx context.Context, m *SocialMessage) (*SendResult, error) {
	url := fmt.Sprintf(
		"https://api.twitter.com/2/dm_conversations/with/%s/messages", m.Recipient,
	)

	payload := map[string]any{"text": m.Text}
	if m.MediaURL != "" {
		// X DMs require a media_id from the upload endpoint, not a URL.
		// The control plane resolves URL → media_id before enqueueing,
		// so we pass through whatever the upstream put on MediaURL.
		payload["attachments"] = []map[string]string{{"media_id": m.MediaURL}}
	}
	body, _ := json.Marshal(payload)

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, strings.NewReader(string(body)))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+a.token)
	req.Header.Set("Content-Type", "application/json")

	resp, err := a.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)

	// X returns 429 with a Retry-After header on rate limit; everything ≥500
	// is transient; 4xx other than 429 is permanent (bad creds, bad recipient).
	if resp.StatusCode >= 500 || resp.StatusCode == http.StatusTooManyRequests {
		return nil, fmt.Errorf("x DM transient (%d): %s", resp.StatusCode, raw)
	}
	if resp.StatusCode >= 400 {
		return nil, fmt.Errorf("%w: x DM rejected (%d): %s", ErrPermanent, resp.StatusCode, raw)
	}

	var parsed struct {
		Data struct {
			DMEventID string `json:"dm_event_id"`
		} `json:"data"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return nil, fmt.Errorf("x DM unparseable response: %w", err)
	}
	return &SendResult{
		ProviderMessageID: parsed.Data.DMEventID,
		StatusCode:        resp.StatusCode,
	}, nil
}

func (a *XDMAdapter) IsTransient(err error) bool {
	return err != nil && !errors.Is(err, ErrPermanent)
}
