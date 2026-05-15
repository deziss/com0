// Package adapter — voice dispatch adapter abstraction.
//
// Outbound voice is fundamentally different from email/SMS: instead of
// sending a payload, we tell the carrier to "dial X and then fetch Y for
// instructions". The IVR flow lives at the URL we hand the carrier; once
// the call connects, the carrier hits inbound-receiver, which renders the
// flow into TwiML and streams it back.
package adapter

import (
	"context"
	"errors"
	"fmt"
)

// VoiceCall is the outbound dial intent.
type VoiceCall struct {
	From string // E.164 caller ID
	To   string // E.164 destination

	// One of FlowURL or FlowID — the adapter passes the URL to the carrier
	// so the IVR engine renders the flow on the next leg.
	FlowURL string
	FlowID  string

	// Status callback — where the carrier should POST call lifecycle events
	// (queued, ringing, in-progress, completed, busy, failed, no-answer).
	StatusCallbackURL string

	// AnswerOnBridge avoids ringing twice (caller hears ringing only when the
	// callee actually picks up, not when we set up the bridge). Off by
	// default; on for IVR transfer flows.
	AnswerOnBridge bool

	MachineDetection bool

	// Internal correlation.
	MessageID string
	TenantID  string
	ProjectID string
}

type SendResult struct {
	ProviderCallID string
	StatusCode     int
}

type Adapter interface {
	Name() string
	PlaceCall(ctx context.Context, c *VoiceCall) (*SendResult, error)
	IsTransient(err error) bool
}

var ErrPermanent = errors.New("permanent send failure")

type Registry struct{ adapters map[string]Adapter }

func NewRegistry() *Registry { return &Registry{adapters: map[string]Adapter{}} }
func (r *Registry) Register(a Adapter) { r.adapters[a.Name()] = a }
func (r *Registry) Get(name string) (Adapter, error) {
	a, ok := r.adapters[name]
	if !ok {
		return nil, fmt.Errorf("adapter %q not registered", name)
	}
	return a, nil
}
func (r *Registry) Names() []string {
	out := make([]string, 0, len(r.adapters))
	for n := range r.adapters {
		out = append(out, n)
	}
	return out
}
