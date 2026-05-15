// Package render builds an outbound VoiceCall from the persisted Message.
//
// Voice payloads come in two shapes:
//
//   1. URL-mode — `{ "flowUrl": "https://your-app.com/twiml" }` — we hand
//      the URL straight to the carrier and our service is out of the way.
//   2. Flow-mode — `{ "flow": { "steps": [...] } }` — we host the IVR
//      JSON DSL ourselves and the carrier fetches a per-call URL pointing
//      at the inbound-receiver's `/v1/voice/flow/<messageId>` endpoint that
//      compiles the DSL on demand.
//
// The dispatcher only needs to know which mode applies + what URL to hand
// the carrier. Compilation happens lazily on the carrier's fetch.
package render

import (
	"encoding/json"
	"fmt"

	"github.com/com0/com0/services/dispatcher-voice/internal/adapter"
	"github.com/com0/com0/services/dispatcher-voice/internal/store"
)

func FromMessage(m *store.Message, publicBaseURL, statusCallbackPath string) (*adapter.VoiceCall, error) {
	out := &adapter.VoiceCall{
		To:        m.ToIdentifier,
		From:      m.FromIdentifier,
		MessageID: m.ID,
		TenantID:  m.TenantID,
		ProjectID: m.ProjectID,
	}
	if statusCallbackPath != "" {
		out.StatusCallbackURL = publicBaseURL + statusCallbackPath
	}

	source := map[string]any{}
	_ = json.Unmarshal(m.RenderedJSON, &source)
	if !hasKeys(source, "flow", "flowUrl") {
		_ = json.Unmarshal(m.PayloadJSON, &source)
	}

	if u, ok := source["flowUrl"].(string); ok && u != "" {
		out.FlowURL = u
		return out, nil
	}
	if _, ok := source["flow"]; ok {
		out.FlowURL = fmt.Sprintf("%s/v1/voice/flow/%s", publicBaseURL, m.ID)
		out.FlowID = m.ID
		return out, nil
	}
	if u, ok := source["url"].(string); ok && u != "" {
		out.FlowURL = u
		return out, nil
	}
	return nil, fmt.Errorf("voice payload must include flowUrl, flow, or url")
}

func hasKeys(m map[string]any, keys ...string) bool {
	for _, k := range keys {
		if v, ok := m[k]; ok && v != nil && v != "" {
			return true
		}
	}
	return false
}
