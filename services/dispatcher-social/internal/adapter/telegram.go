package adapter

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"time"
)

// TelegramAdapter sends via the Telegram Bot API.
//
//	https://api.telegram.org/bot<token>/sendMessage
//	https://api.telegram.org/bot<token>/sendPhoto
type TelegramAdapter struct {
	token string
	http  *http.Client
}

func NewTelegram(token string) *TelegramAdapter {
	return &TelegramAdapter{token: token, http: &http.Client{Timeout: 30 * time.Second}}
}

func (a *TelegramAdapter) Channel() string { return "TELEGRAM" }

func (a *TelegramAdapter) Send(ctx context.Context, m *SocialMessage) (*SendResult, error) {
	method := "sendMessage"
	body := map[string]any{"chat_id": m.Recipient, "text": m.Text}
	if m.MediaURL != "" {
		switch m.MediaKind {
		case "image":
			method = "sendPhoto"
			body = map[string]any{"chat_id": m.Recipient, "photo": m.MediaURL, "caption": m.Text}
		case "video":
			method = "sendVideo"
			body = map[string]any{"chat_id": m.Recipient, "video": m.MediaURL, "caption": m.Text}
		case "document":
			method = "sendDocument"
			body = map[string]any{"chat_id": m.Recipient, "document": m.MediaURL, "caption": m.Text}
		}
	}
	url := fmt.Sprintf("https://api.telegram.org/bot%s/%s", a.token, method)
	return doJSONPost(ctx, a.http, url, nil, body, "result.message_id")
}

func (a *TelegramAdapter) IsTransient(err error) bool {
	return err != nil && !errors.Is(err, ErrPermanent)
}

// doJSONPost is a tiny shared helper used by every social adapter — they
// all POST JSON, all return either {ok: false, error} or a deterministic
// success shape, all classify errors the same way.
//
// `successPath` is dot-notation pointing at the provider's message id
// (e.g. "result.message_id" for Telegram, "id" for Messenger).
func doJSONPost(
	ctx context.Context,
	client *http.Client,
	url string,
	headers map[string]string,
	body map[string]any,
	successPath string,
) (*SendResult, error) {
	buf, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(buf))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	respBody, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 500 {
		return nil, fmt.Errorf("provider %d: %s", resp.StatusCode, string(respBody))
	}
	if resp.StatusCode >= 400 {
		return nil, fmt.Errorf("%w: provider %d: %s", ErrPermanent, resp.StatusCode, string(respBody))
	}
	var parsed map[string]any
	_ = json.Unmarshal(respBody, &parsed)
	id := digJSON(parsed, successPath)
	return &SendResult{ProviderMessageID: stringOf(id), StatusCode: resp.StatusCode}, nil
}

func digJSON(v any, path string) any {
	cur := v
	start := 0
	for i := 0; i <= len(path); i++ {
		if i == len(path) || path[i] == '.' {
			seg := path[start:i]
			if m, ok := cur.(map[string]any); ok {
				cur = m[seg]
			} else {
				return nil
			}
			start = i + 1
		}
	}
	return cur
}

func stringOf(v any) string {
	switch t := v.(type) {
	case string:
		return t
	case float64:
		return fmt.Sprintf("%d", int64(t))
	case int:
		return fmt.Sprintf("%d", t)
	}
	if v == nil {
		return ""
	}
	return fmt.Sprintf("%v", v)
}
