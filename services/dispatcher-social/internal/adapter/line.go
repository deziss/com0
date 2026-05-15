package adapter

import (
	"context"
	"errors"
	"net/http"
	"time"
)

// LINEAdapter pushes messages via the LINE Messaging API.
//
//	https://api.line.me/v2/bot/message/push
type LINEAdapter struct {
	token string
	http  *http.Client
}

func NewLINE(token string) *LINEAdapter {
	return &LINEAdapter{token: token, http: &http.Client{Timeout: 30 * time.Second}}
}

func (a *LINEAdapter) Channel() string { return "LINE" }

func (a *LINEAdapter) Send(ctx context.Context, m *SocialMessage) (*SendResult, error) {
	msg := map[string]any{"type": "text", "text": m.Text}
	if m.MediaURL != "" {
		switch m.MediaKind {
		case "image":
			msg = map[string]any{
				"type":               "image",
				"originalContentUrl": m.MediaURL,
				"previewImageUrl":    m.MediaURL,
			}
		case "video":
			msg = map[string]any{
				"type":               "video",
				"originalContentUrl": m.MediaURL,
				"previewImageUrl":    m.MediaURL,
			}
		}
	}
	body := map[string]any{
		"to":       m.Recipient,
		"messages": []any{msg},
	}
	headers := map[string]string{
		"Authorization": "Bearer " + a.token,
	}
	return doJSONPost(ctx, a.http, "https://api.line.me/v2/bot/message/push", headers, body, "")
}

func (a *LINEAdapter) IsTransient(err error) bool {
	return err != nil && !errors.Is(err, ErrPermanent)
}
