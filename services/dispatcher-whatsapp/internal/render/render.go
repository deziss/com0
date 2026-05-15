// Package render builds an adapter.WhatsAppMessage from the persisted Message.
//
// Two shapes are supported:
//   1. Freeform text — `{ "text": "...", "mediaUrls": [...] }` in payload.
//   2. Template (HSM) — `{ "template": { "name": "...", "language": "en_US",
//      "components": [...] } }`. Components mirror Meta's structure so
//      callers can pass them through verbatim from a template definition.
package render

import (
	"encoding/json"

	"github.com/com0/com0/services/dispatcher-whatsapp/internal/adapter"
	"github.com/com0/com0/services/dispatcher-whatsapp/internal/store"
)

func FromMessage(m *store.Message) *adapter.WhatsAppMessage {
	out := &adapter.WhatsAppMessage{
		To:        m.ToIdentifier,
		From:      m.FromIdentifier,
		MessageID: m.ID,
		TenantID:  m.TenantID,
		ProjectID: m.ProjectID,
	}

	source := map[string]any{}
	_ = json.Unmarshal(m.RenderedJSON, &source)
	if !hasKeys(source, "text", "template", "media") {
		_ = json.Unmarshal(m.PayloadJSON, &source)
	}

	if t, ok := source["template"].(map[string]any); ok && t != nil {
		out.Template = templateFromMap(t)
		return out
	}

	if media, ok := source["media"].(map[string]any); ok && media != nil {
		out.Media = &adapter.Media{
			Kind:     stringOr(media, "kind", "image"),
			URL:      stringOr(media, "url", ""),
			Caption:  stringOr(media, "caption", ""),
			Filename: stringOr(media, "filename", ""),
		}
	}
	out.Text = firstString(source, "text", "body")
	return out
}

func templateFromMap(m map[string]any) *adapter.Template {
	t := &adapter.Template{
		Name:          stringOr(m, "name", ""),
		LanguageBCP47: firstString(m, "language", "languageBcp47", "lang"),
	}
	if t.LanguageBCP47 == "" {
		// Meta requires `language.code`. Default to en_US so a misconfigured
		// template at least produces a useful provider-level error rather
		// than a silent local validation pass.
		t.LanguageBCP47 = "en_US"
	}
	comps, _ := m["components"].([]any)
	for _, c := range comps {
		cm, ok := c.(map[string]any)
		if !ok {
			continue
		}
		comp := adapter.TemplateComponent{
			Type:    stringOr(cm, "type", "body"),
			SubType: stringOr(cm, "subType", ""),
		}
		if i, ok := cm["index"].(float64); ok {
			ix := int(i)
			comp.Index = &ix
		}
		params, _ := cm["parameters"].([]any)
		for _, p := range params {
			pm, ok := p.(map[string]any)
			if !ok {
				continue
			}
			tp := adapter.TemplateParameter{Type: stringOr(pm, "type", "text")}
			if v, ok := pm["text"].(string); ok {
				tp.Text = v
			}
			if v, ok := pm["image"].(string); ok {
				tp.Image = v
			} else if im, ok := pm["image"].(map[string]any); ok {
				tp.Image = stringOr(im, "link", stringOr(im, "url", ""))
			}
			comp.Parameters = append(comp.Parameters, tp)
		}
		t.Components = append(t.Components, comp)
	}
	return t
}

func hasKeys(m map[string]any, keys ...string) bool {
	for _, k := range keys {
		if _, ok := m[k]; ok {
			return true
		}
	}
	return false
}

func stringOr(m map[string]any, k, def string) string {
	if v, ok := m[k].(string); ok {
		return v
	}
	return def
}

func firstString(m map[string]any, keys ...string) string {
	for _, k := range keys {
		if v, ok := m[k].(string); ok && v != "" {
			return v
		}
	}
	return ""
}
