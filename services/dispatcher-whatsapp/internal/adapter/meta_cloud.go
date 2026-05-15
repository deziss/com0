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

// MetaCloudAdapter targets the WhatsApp Business Cloud API hosted by Meta.
// https://developers.facebook.com/docs/whatsapp/cloud-api
type MetaCloudAdapter struct {
	phoneID     string
	accessToken string
	apiVersion  string
	baseURL     string
	http        *http.Client
}

func NewMetaCloud(phoneID, accessToken, apiVersion string) *MetaCloudAdapter {
	return &MetaCloudAdapter{
		phoneID:     phoneID,
		accessToken: accessToken,
		apiVersion:  apiVersion,
		baseURL:     "https://graph.facebook.com",
		http:        &http.Client{Timeout: 30 * time.Second},
	}
}

func (a *MetaCloudAdapter) Name() string  { return "meta_wa_cloud" }
func (a *MetaCloudAdapter) MaxRPS() int   { return 80 }

func (a *MetaCloudAdapter) Send(ctx context.Context, msg *WhatsAppMessage) (*SendResult, error) {
	body := a.buildBody(msg)
	buf, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	url := fmt.Sprintf("%s/%s/%s/messages", a.baseURL, a.apiVersion, a.phoneID)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(buf))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+a.accessToken)

	resp, err := a.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	respBody, _ := io.ReadAll(resp.Body)

	if resp.StatusCode >= 400 {
		// Meta returns 4xx for permanent errors (invalid recipient, template
		// not approved, …) and 5xx for transient. Coarse classification here.
		if resp.StatusCode >= 400 && resp.StatusCode < 500 {
			return nil, fmt.Errorf("%w: meta %d: %s", ErrPermanent, resp.StatusCode, string(respBody))
		}
		return nil, fmt.Errorf("meta %d: %s", resp.StatusCode, string(respBody))
	}

	// Successful response shape: { messages: [{ id: "wamid..." }], ... }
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

func (a *MetaCloudAdapter) IsTransient(err error) bool {
	return err != nil && !isPermanent(err)
}

func isPermanent(err error) bool {
	if err == nil {
		return false
	}
	return errorsHasPermanent(err)
}

// avoid pulling errors.Is for a tiny check
func errorsHasPermanent(err error) bool {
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

// buildBody maps WhatsAppMessage onto Meta's JSON envelope.
func (a *MetaCloudAdapter) buildBody(msg *WhatsAppMessage) map[string]any {
	body := map[string]any{
		"messaging_product": "whatsapp",
		"recipient_type":    "individual",
		"to":                msg.To,
	}

	switch {
	case msg.Template != nil:
		body["type"] = "template"
		body["template"] = templateToMeta(msg.Template)
	case msg.Media != nil:
		body["type"] = msg.Media.Kind
		mediaObj := map[string]any{"link": msg.Media.URL}
		if msg.Media.Caption != "" {
			mediaObj["caption"] = msg.Media.Caption
		}
		if msg.Media.Filename != "" {
			mediaObj["filename"] = msg.Media.Filename
		}
		body[msg.Media.Kind] = mediaObj
	default:
		body["type"] = "text"
		body["text"] = map[string]any{"body": msg.Text, "preview_url": false}
	}
	return body
}

func templateToMeta(t *Template) map[string]any {
	out := map[string]any{
		"name":     t.Name,
		"language": map[string]string{"code": t.LanguageBCP47},
	}
	if len(t.Components) == 0 {
		return out
	}
	comps := make([]map[string]any, 0, len(t.Components))
	for _, c := range t.Components {
		comp := map[string]any{"type": c.Type}
		if c.SubType != "" {
			comp["sub_type"] = c.SubType
		}
		if c.Index != nil {
			comp["index"] = *c.Index
		}
		params := make([]map[string]any, 0, len(c.Parameters))
		for _, p := range c.Parameters {
			pj := map[string]any{"type": p.Type}
			switch p.Type {
			case "text":
				pj["text"] = p.Text
			case "image":
				pj["image"] = map[string]string{"link": p.Image}
			}
			params = append(params, pj)
		}
		if len(params) > 0 {
			comp["parameters"] = params
		}
		comps = append(comps, comp)
	}
	out["components"] = comps
	return out
}
