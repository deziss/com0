package adapter

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"time"
)

// DiscordAdapter sends to channels (or DM channels) via the Discord HTTP API.
//
// For DMs the caller must first resolve a DM channel id via POST /users/@me/channels.
// The dispatcher treats `Recipient` as the destination channel id directly.
type DiscordAdapter struct {
	token string
	http  *http.Client
}

func NewDiscord(token string) *DiscordAdapter {
	return &DiscordAdapter{token: token, http: &http.Client{Timeout: 30 * time.Second}}
}

func (a *DiscordAdapter) Channel() string { return "DISCORD" }

func (a *DiscordAdapter) Send(ctx context.Context, m *SocialMessage) (*SendResult, error) {
	url := fmt.Sprintf("https://discord.com/api/v10/channels/%s/messages", m.Recipient)
	body := map[string]any{"content": m.Text}
	if m.MediaURL != "" {
		body["embeds"] = []any{map[string]any{"image": map[string]any{"url": m.MediaURL}}}
	}
	headers := map[string]string{
		"Authorization": "Bot " + a.token,
	}
	return doJSONPost(ctx, a.http, url, headers, body, "id")
}

func (a *DiscordAdapter) IsTransient(err error) bool {
	return err != nil && !errors.Is(err, ErrPermanent)
}
