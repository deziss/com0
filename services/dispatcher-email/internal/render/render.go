// Package render extracts the rendered email shape produced by the control
// plane's TemplateRenderer (Handlebars + MJML) and turns it into the
// adapter-friendly EmailMessage. Templates are rendered server-side at
// enqueue-time so dispatchers don't need their own template engine — but
// raw `body`-style sends (no template) are also supported.
package render

import (
	"encoding/json"

	"github.com/com0/com0/services/dispatcher-email/internal/adapter"
	"github.com/com0/com0/services/dispatcher-email/internal/store"
)

// FromMessage builds an EmailMessage from the persisted Message row.
//
// Resolution order for body content:
//  1. message.rendered_json — set by control-plane TemplateRenderer (preferred)
//  2. message.payload_json  — raw send-as-data path (no template)
func FromMessage(m *store.Message) (*adapter.EmailMessage, error) {
	out := &adapter.EmailMessage{
		To:        []string{m.ToIdentifier},
		From:      m.FromIdentifier,
		Subject:   m.Subject,
		MessageID: m.ID,
		TenantID:  m.TenantID,
		ProjectID: m.ProjectID,
	}

	rendered := map[string]any{}
	_ = json.Unmarshal(m.RenderedJSON, &rendered)
	if hasNonEmpty(rendered) {
		applyMap(out, rendered)
		return out, nil
	}

	payload := map[string]any{}
	_ = json.Unmarshal(m.PayloadJSON, &payload)
	applyMap(out, payload)
	return out, nil
}

func hasNonEmpty(m map[string]any) bool {
	for _, v := range m {
		if v != nil && v != "" {
			return true
		}
	}
	return false
}

func applyMap(out *adapter.EmailMessage, m map[string]any) {
	if v, ok := m["subject"].(string); ok && out.Subject == "" {
		out.Subject = v
	}
	if v, ok := m["html"].(string); ok {
		out.HTMLBody = v
	}
	if v, ok := m["text"].(string); ok {
		out.TextBody = v
	}
	if v, ok := m["fromName"].(string); ok {
		out.FromName = v
	}
	if v, ok := m["replyTo"].(string); ok {
		out.ReplyTo = v
	}
	if cc, ok := m["cc"].([]any); ok {
		for _, c := range cc {
			if s, ok := c.(string); ok {
				out.Cc = append(out.Cc, s)
			}
		}
	}
	if hdr, ok := m["headers"].(map[string]any); ok {
		out.Headers = make(map[string]string, len(hdr))
		for k, v := range hdr {
			if s, ok := v.(string); ok {
				out.Headers[k] = s
			}
		}
	}
}
