package events

import "time"

// InboundEvent is the canonical, normalized shape every provider handler
// publishes to Kafka. Downstream services (conversation, dispatcher, billing)
// only ever see this — never raw provider payloads — so adding a new
// provider doesn't ripple through the platform.
type InboundEvent struct {
	ID            string         `json:"id"`
	OccurredAt    time.Time      `json:"occurredAt"`
	Channel       string         `json:"channel"`     // EMAIL | SMS | WHATSAPP | VOICE | ...
	Provider      string         `json:"provider"`    // twilio | sendgrid | meta_wa_cloud | ...
	Kind          string         `json:"kind"`        // message_received | delivery_receipt | bounce | ...
	From          string         `json:"from,omitempty"`
	To            string         `json:"to,omitempty"`
	ProviderMsgID string         `json:"providerMessageId,omitempty"`
	// Echo of the X-Com0-Message-Id we attached on outbound — lets the
	// receiver correlate delivery receipts with the original Message row.
	OurMessageID  string         `json:"ourMessageId,omitempty"`
	Body          string         `json:"body,omitempty"`
	MediaURLs     []string       `json:"mediaUrls,omitempty"`
	Raw           map[string]any `json:"raw,omitempty"`
}
