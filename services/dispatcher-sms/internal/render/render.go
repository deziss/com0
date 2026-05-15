// Package render extracts the rendered SMS payload from the persisted Message.
package render

import (
	"encoding/json"

	"github.com/com0/com0/services/dispatcher-sms/internal/adapter"
	"github.com/com0/com0/services/dispatcher-sms/internal/store"
)

// FromMessage prefers `rendered_json.body` (set by the control-plane
// TemplateRenderer) and falls back to `payload_json.text`. Media URLs from
// either path become MMS attachments.
func FromMessage(m *store.Message) (*adapter.SMSMessage, error) {
	out := &adapter.SMSMessage{
		To:        m.ToIdentifier,
		From:      m.FromIdentifier,
		MessageID: m.ID,
		TenantID:  m.TenantID,
		ProjectID: m.ProjectID,
	}

	rendered := map[string]any{}
	_ = json.Unmarshal(m.RenderedJSON, &rendered)
	if body, ok := rendered["body"].(string); ok && body != "" {
		out.Body = body
	}
	if media, ok := rendered["mediaUrls"].([]any); ok {
		for _, u := range media {
			if s, ok := u.(string); ok {
				out.MediaURLs = append(out.MediaURLs, s)
			}
		}
	}

	if out.Body == "" {
		payload := map[string]any{}
		_ = json.Unmarshal(m.PayloadJSON, &payload)
		if t, ok := payload["text"].(string); ok {
			out.Body = t
		}
		if t, ok := payload["body"].(string); ok && out.Body == "" {
			out.Body = t
		}
		if media, ok := payload["mediaUrls"].([]any); ok && len(out.MediaURLs) == 0 {
			for _, u := range media {
				if s, ok := u.(string); ok {
					out.MediaURLs = append(out.MediaURLs, s)
				}
			}
		}
	}
	return out, nil
}
