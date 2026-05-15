// Package adapter defines the SMS provider abstraction. Each provider lives
// in its own file in this package and registers itself via NewRegistry +
// the Register call in cmd/main.go.
package adapter

import (
	"context"
	"errors"
	"fmt"
)

// SMSMessage carries the rendered, send-ready payload.
type SMSMessage struct {
	From string
	To   string
	Body string
	// Optional MMS media URLs.
	MediaURLs []string
	// Internal fields for cost attribution + delivery-receipt correlation.
	MessageID string
	TenantID  string
	ProjectID string
}

type SendResult struct {
	ProviderMessageID string
	Segments          int
	StatusCode        int
	RawResponse       string
	// Provider's quoted price in micro-USD (when available — not all
	// providers return per-message cost on the send response).
	CostMicrosUSD int64
}

type Adapter interface {
	Name() string
	Send(ctx context.Context, msg *SMSMessage) (*SendResult, error)
	MaxRPS() int
	IsTransient(err error) bool
	// SupportsCountry lets the LCR engine pre-filter providers.
	SupportsCountry(iso2 string) bool
}

var ErrPermanent = errors.New("permanent send failure")

type Registry struct{ adapters map[string]Adapter }

func NewRegistry() *Registry { return &Registry{adapters: map[string]Adapter{}} }

func (r *Registry) Register(a Adapter)      { r.adapters[a.Name()] = a }
func (r *Registry) Names() []string {
	out := make([]string, 0, len(r.adapters))
	for n := range r.adapters {
		out = append(out, n)
	}
	return out
}
func (r *Registry) Get(name string) (Adapter, error) {
	a, ok := r.adapters[name]
	if !ok {
		return nil, fmt.Errorf("adapter %q not registered", name)
	}
	return a, nil
}
