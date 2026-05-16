// Adapter abstraction for RCS.
//
// We mirror the shape of the other dispatchers so the consumer logic
// stays uniform: every adapter declares Name + Send + Capability check.
// Capability check is RCS-specific — not every Android handset supports
// RCS even within Google Messages, and pre-flighting prevents wasted
// API calls (RBM bills per probe and per send).

package adapter

import (
	"context"
	"errors"
	"fmt"
)

type RichCard struct {
	Title       string
	Description string
	ImageURL    string
	Suggestions []Suggestion
}

type Suggestion struct {
	Text string
	// One of: ACTION_REPLY | ACTION_OPEN_URL | ACTION_DIAL | ACTION_LOCATION
	Kind    string
	Payload string // URL for OPEN_URL, phone for DIAL, postback for REPLY
}

type RCSMessage struct {
	MessageID  string
	TenantID   string
	ProjectID  string
	To         string // E.164
	AgentID    string
	Text       string     // simple fallback if Cards is empty
	Cards      []RichCard // rendered carousel when >1
	Suggestions []Suggestion // top-level chip suggestions when Cards empty
}

type SendResult struct {
	ProviderMessageID string
	StatusCode        int
	RawResponse       string
}

type Capability struct {
	Supported    bool
	Features     []string // RICH_CARD_STANDALONE, RICH_CARD_CAROUSEL, ACTION_CREATE_CALENDAR_EVENT...
	Reachability string   // REACHABILITY_REACHABLE | UNREACHABLE | UNKNOWN
}

type Adapter interface {
	Name() string
	Send(ctx context.Context, msg *RCSMessage) (*SendResult, error)
	Capability(ctx context.Context, recipient string) (Capability, error)
	IsTransient(err error) bool
}

var ErrPermanent = errors.New("permanent RCS failure")
var ErrFallbackSMS = errors.New("recipient is not RCS-capable; dispatch fallback")

type Registry struct{ adapters map[string]Adapter }

func NewRegistry() *Registry { return &Registry{adapters: map[string]Adapter{}} }
func (r *Registry) Register(a Adapter) { r.adapters[a.Name()] = a }
func (r *Registry) Get(name string) (Adapter, error) {
	a, ok := r.adapters[name]
	if !ok {
		return nil, fmt.Errorf("rcs adapter %q not registered", name)
	}
	return a, nil
}
func (r *Registry) Default() Adapter {
	for _, a := range r.adapters {
		return a
	}
	return nil
}
