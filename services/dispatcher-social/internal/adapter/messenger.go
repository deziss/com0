package adapter

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"time"
)

// MessengerAdapter targets Facebook Messenger + Instagram Direct via the
// Meta Graph API. They share the same /me/messages endpoint shape; the
// `messaging_product` field tells Meta which inbox.
type MessengerAdapter struct {
	channel string // MESSENGER | INSTAGRAM
	token   string
	pageID  string
	http    *http.Client
}

func NewMessenger(token string) *MessengerAdapter {
	return &MessengerAdapter{
		channel: "MESSENGER",
		token:   token,
		http:    &http.Client{Timeout: 30 * time.Second},
	}
}

func NewInstagram(token, pageID string) *MessengerAdapter {
	return &MessengerAdapter{
		channel: "INSTAGRAM",
		token:   token,
		pageID:  pageID,
		http:    &http.Client{Timeout: 30 * time.Second},
	}
}

func (a *MessengerAdapter) Channel() string { return a.channel }

func (a *MessengerAdapter) Send(ctx context.Context, m *SocialMessage) (*SendResult, error) {
	// IG and Messenger both POST to /<page-id>/messages with PSID + content.
	pageID := a.pageID
	if pageID == "" {
		pageID = "me"
	}
	url := fmt.Sprintf("https://graph.facebook.com/v21.0/%s/messages?access_token=%s",
		pageID, a.token)

	productKey := "messenger"
	if a.channel == "INSTAGRAM" {
		productKey = "instagram"
	}

	body := map[string]any{
		"recipient":         map[string]any{"id": m.Recipient},
		"messaging_product": productKey,
		"message":           map[string]any{"text": m.Text},
	}
	if m.MediaURL != "" {
		body["message"] = map[string]any{
			"attachment": map[string]any{
				"type":    m.MediaKind,
				"payload": map[string]any{"url": m.MediaURL, "is_reusable": true},
			},
		}
	}
	return doJSONPost(ctx, a.http, url, nil, body, "message_id")
}

func (a *MessengerAdapter) IsTransient(err error) bool {
	return err != nil && !errors.Is(err, ErrPermanent)
}
