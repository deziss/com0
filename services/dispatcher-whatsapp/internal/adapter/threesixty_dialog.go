package adapter

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"time"
)

// ThreeSixtyDialogAdapter targets the 360dialog WhatsApp Business API.
// 360dialog is a BSP (Business Solution Provider) that exposes an endpoint
// compatible with the Meta Cloud API shape, but hosted on 360dialog
// infrastructure rather than Meta directly.
//
// https://docs.360dialog.com/whatsapp-api/whatsapp-api/message-types
type ThreeSixtyDialogAdapter struct {
	apiKey  string
	baseURL string // https://waba.360dialog.io
	http    *http.Client
}

func NewThreeSixtyDialog(apiKey, baseURL string) *ThreeSixtyDialogAdapter {
	if baseURL == "" {
		baseURL = "https://waba.360dialog.io"
	}
	return &ThreeSixtyDialogAdapter{
		apiKey:  apiKey,
		baseURL: baseURL,
		http:    &http.Client{Timeout: 30 * time.Second},
	}
}

func (a *ThreeSixtyDialogAdapter) Name() string  { return "threesixty_dialog" }
func (a *ThreeSixtyDialogAdapter) MaxRPS() int   { return 80 }

func (a *ThreeSixtyDialogAdapter) Send(ctx context.Context, msg *WhatsAppMessage) (*SendResult, error) {
	body := a.buildBody(msg)
	buf, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	url := a.baseURL + "/v1/messages"
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(buf))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("D360-API-KEY", a.apiKey)

	resp, err := a.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	respBody, _ := io.ReadAll(resp.Body)

	if resp.StatusCode >= 400 {
		if resp.StatusCode < 500 {
			return nil, fmt.Errorf("%w: 360dialog %d: %s", ErrPermanent, resp.StatusCode, string(respBody))
		}
		return nil, fmt.Errorf("360dialog %d: %s", resp.StatusCode, string(respBody))
	}
	// 360dialog response: { "messages": [{ "id": "gBEGkYiEB1VXAglK1ZEqA1YKPrU" }] }
	var parsed struct {
		Messages []struct{ ID string `json:"id"` } `json:"messages"`
	}
	_ = json.Unmarshal(respBody, &parsed)
	id := ""
	if len(parsed.Messages) > 0 {
		id = parsed.Messages[0].ID
	}
	return &SendResult{ProviderMessageID: id, StatusCode: resp.StatusCode, RawResponse: string(respBody)}, nil
}

func (a *ThreeSixtyDialogAdapter) IsTransient(err error) bool {
	return err != nil && !is360Permanent(err)
}

func is360Permanent(err error) bool {
	if err == nil {
		return false
	}
	for e := err; e != nil; {
		if e == ErrPermanent {
			return true
		}
		u, ok := e.(interface{ Unwrap() error })
		if !ok {
			return false
		}
		e = u.Unwrap()
	}
	return false
}

// buildBody maps WhatsAppMessage to the 360dialog v1/messages JSON shape.
// 360dialog mirrors Meta Cloud API structure closely.
func (a *ThreeSixtyDialogAdapter) buildBody(msg *WhatsAppMessage) map[string]any {
	body := map[string]any{
		"to":                msg.To,
		"messaging_product": "whatsapp",
	}
	switch {
	case msg.Template != nil:
		body["type"] = "template"
		body["template"] = map[string]any{
			"name":     msg.Template.Name,
			"language": map[string]string{"code": msg.Template.LanguageBCP47},
		}
		if len(msg.Template.Components) > 0 {
			comps := make([]map[string]any, 0, len(msg.Template.Components))
			for _, c := range msg.Template.Components {
				comp := map[string]any{"type": c.Type}
				params := make([]map[string]any, 0)
				for _, p := range c.Parameters {
					pj := map[string]any{"type": p.Type}
					if p.Type == "text" {
						pj["text"] = p.Text
					}
					params = append(params, pj)
				}
				if len(params) > 0 {
					comp["parameters"] = params
				}
				comps = append(comps, comp)
			}
			body["template"].(map[string]any)["components"] = comps
		}
	case msg.Media != nil:
		body["type"] = msg.Media.Kind
		media := map[string]any{"link": msg.Media.URL}
		if msg.Media.Caption != "" {
			media["caption"] = msg.Media.Caption
		}
		body[msg.Media.Kind] = media
	default:
		body["type"] = "text"
		body["text"] = map[string]any{"body": msg.Text}
	}
	return body
}
