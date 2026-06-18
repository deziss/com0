// Package adapter — social DM adapters share one interface but route by
// channel rather than by named provider, since each channel has exactly one
// canonical provider (Telegram → Bot API, LINE → Messaging API, etc.).
package adapter

import (
	"context"
	"errors"
	"fmt"
)

// SocialMessage covers the union of fields each platform supports. Adapters
// pick the subset they need; unsupported fields are ignored.
type SocialMessage struct {
	Channel    string  // INSTAGRAM | MESSENGER | TELEGRAM | LINE | DISCORD | X | SLACK
	Recipient  string  // platform-specific id (chat_id / user_id / channel_id)
	Text       string
	MediaURL   string
	MediaKind  string  // image | video | audio | document

	// Internal correlation.
	MessageID string
	TenantID  string
	ProjectID string
}

type SendResult struct {
	ProviderMessageID string
	StatusCode        int
}

type Adapter interface {
	Channel() string
	Send(ctx context.Context, m *SocialMessage) (*SendResult, error)
	IsTransient(err error) bool
}

var ErrPermanent = errors.New("permanent send failure")

// Registry — keyed by channel, since each channel maps to exactly one adapter.
type Registry struct{ byChannel map[string]Adapter }

func NewRegistry() *Registry { return &Registry{byChannel: map[string]Adapter{}} }
func (r *Registry) Register(a Adapter) { r.byChannel[a.Channel()] = a }
func (r *Registry) For(channel string) (Adapter, error) {
	a, ok := r.byChannel[channel]
	if !ok {
		return nil, fmt.Errorf("no adapter for channel %q", channel)
	}
	return a, nil
}
func (r *Registry) Channels() []string {
	out := make([]string, 0, len(r.byChannel))
	for k := range r.byChannel {
		out = append(out, k)
	}
	return out
}
