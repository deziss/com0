// Package render — extracts the push payload (title/body/etc) from the
// persisted Message. The same payload is reused for every device the
// dispatcher fans out to; only the Token + Platform differ per send.
package render

import (
	"encoding/json"

	"github.com/com0/com0/services/dispatcher-push/internal/adapter"
	"github.com/com0/com0/services/dispatcher-push/internal/store"
)

// Base returns the common adapter.PushMessage built from the rendered or raw
// payload — caller fills in Token + Platform per device before calling Send.
func Base(m *store.Message) *adapter.PushMessage {
	out := &adapter.PushMessage{
		MessageID: m.ID,
		TenantID:  m.TenantID,
		ProjectID: m.ProjectID,
	}
	source := map[string]any{}
	_ = json.Unmarshal(m.RenderedJSON, &source)
	if !hasContent(source) {
		_ = json.Unmarshal(m.PayloadJSON, &source)
	}

	if v, ok := source["title"].(string); ok {
		out.Title = v
	}
	if v, ok := source["body"].(string); ok {
		out.Body = v
	}
	if v, ok := source["image"].(string); ok {
		out.ImageURL = v
	}
	if v, ok := source["sound"].(string); ok {
		out.Sound = v
	}
	if b, ok := source["badge"].(float64); ok {
		bi := int(b)
		out.Badge = &bi
	}
	if data, ok := source["data"].(map[string]any); ok {
		out.Data = stringMap(data)
	}
	if v, ok := source["category"].(string); ok {
		out.APNSCategory = v
	}
	if v, ok := source["threadId"].(string); ok {
		out.APNSThreadID = v
	}
	if b, ok := source["mutableContent"].(bool); ok {
		out.APNSContentMutable = b
	}
	return out
}

func hasContent(m map[string]any) bool {
	for _, k := range []string{"title", "body", "image"} {
		if _, ok := m[k]; ok {
			return true
		}
	}
	return false
}

func stringMap(m map[string]any) map[string]string {
	out := make(map[string]string, len(m))
	for k, v := range m {
		switch t := v.(type) {
		case string:
			out[k] = t
		case bool, float64:
			out[k] = fmtAny(v)
		default:
			b, _ := json.Marshal(v)
			out[k] = string(b)
		}
	}
	return out
}

func fmtAny(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}
