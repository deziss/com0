// Package render — extracts the social-channel payload from the persisted
// Message. All five channels accept the same payload shape (text + optional
// media URL); the adapter uses Channel() to know which API to call.
package render

import (
	"encoding/json"

	"github.com/com0/com0/services/dispatcher-social/internal/adapter"
	"github.com/com0/com0/services/dispatcher-social/internal/store"
)

func FromMessage(m *store.Message) *adapter.SocialMessage {
	out := &adapter.SocialMessage{
		Channel:   m.Channel,
		Recipient: m.ToIdentifier,
		MessageID: m.ID,
		TenantID:  m.TenantID,
		ProjectID: m.ProjectID,
	}
	source := map[string]any{}
	_ = json.Unmarshal(m.RenderedJSON, &source)
	if !hasContent(source) {
		_ = json.Unmarshal(m.PayloadJSON, &source)
	}
	if v, ok := source["text"].(string); ok {
		out.Text = v
	}
	if v, ok := source["body"].(string); ok && out.Text == "" {
		out.Text = v
	}
	if media, ok := source["media"].(map[string]any); ok {
		if u, ok := media["url"].(string); ok {
			out.MediaURL = u
		}
		if k, ok := media["kind"].(string); ok {
			out.MediaKind = k
		}
	}
	return out
}

func hasContent(m map[string]any) bool {
	for _, k := range []string{"text", "body", "media"} {
		if _, ok := m[k]; ok {
			return true
		}
	}
	return false
}
