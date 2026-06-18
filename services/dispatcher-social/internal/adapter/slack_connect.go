package adapter

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"time"
)

// SlackConnectAdapter sends DMs / channel messages via the Slack Web API.
// Supports both Slack Connect (cross-org channels) and internal workspaces.
//
// https://api.slack.com/methods/chat.postMessage
type SlackConnectAdapter struct {
	botToken string // xoxb-... or xoxp-...
	http     *http.Client
}

func NewSlackConnect(botToken string) *SlackConnectAdapter {
	return &SlackConnectAdapter{
		botToken: botToken,
		http:     &http.Client{Timeout: 30 * time.Second},
	}
}

func (a *SlackConnectAdapter) Channel() string { return "SLACK" }

func (a *SlackConnectAdapter) Send(ctx context.Context, m *SocialMessage) (*SendResult, error) {
	body := map[string]any{
		"channel": m.Recipient, // channel ID, DM channel ID, or @username
		"text":    m.Text,
	}
	// Attach media as an image block if provided.
	if m.MediaURL != "" && m.MediaKind == "image" {
		body["blocks"] = []map[string]any{
			{
				"type": "section",
				"text": map[string]any{"type": "mrkdwn", "text": m.Text},
			},
			{
				"type":      "image",
				"image_url": m.MediaURL,
				"alt_text":  "attachment",
			},
		}
		body["text"] = "" // blocks takes precedence; text is fallback notification
	}
	return doJSONPost(
		ctx,
		a.http,
		"https://slack.com/api/chat.postMessage",
		map[string]string{"Authorization": "Bearer " + a.botToken},
		body,
		"ts", // Slack returns the message timestamp as its ID
	)
}

func (a *SlackConnectAdapter) IsTransient(err error) bool {
	return err != nil && !errors.Is(err, ErrPermanent)
}

// NewSlackConnectFromOAuth wraps an OAuth user token (xoxp-...) for use in
// Slack Connect cross-org channels where the bot is the invited app.
func NewSlackConnectFromOAuth(oauthToken string) *SlackConnectAdapter {
	return NewSlackConnect(oauthToken)
}

// SlackError is a permanent send failure reported by the Slack API JSON envelope.
type SlackError struct{ Code string }

func (e *SlackError) Error() string { return fmt.Sprintf("slack error: %s", e.Code) }
func (e *SlackError) Is(target error) bool {
	_, ok := target.(*SlackError)
	return ok
}
