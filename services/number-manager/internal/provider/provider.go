// Provider abstraction.
//
// Every carrier we integrate with implements the same four-method
// interface. The lifecycle service picks one by name and calls into it.
// Plan §4.2 lists ~10 providers; for now Twilio is wired and the
// registry pattern lets us add the rest without touching callers.

package provider

import (
	"context"
	"errors"
)

type Capability string

const (
	CapSMS   Capability = "SMS"
	CapMMS   Capability = "MMS"
	CapVoice Capability = "VOICE"
	CapFax   Capability = "FAX"
)

type SearchQuery struct {
	CountryCode  string       // ISO-3166 alpha-2, e.g. "US"
	AreaCode     string       // optional, e.g. "415"
	Contains     string       // optional digit substring
	Capabilities []Capability // ANY-match
	Limit        int
}

type AvailableNumber struct {
	Address      string       `json:"address"`
	CountryCode  string       `json:"countryCode"`
	Capabilities []Capability `json:"capabilities"`
	PriceMicros  int64        `json:"priceMicros"`
	ProviderRef  string       `json:"providerRef"` // opaque, sent back on Purchase
}

type PurchaseResult struct {
	Address     string `json:"address"`
	ProviderID  string `json:"providerId"` // carrier-side identifier of the row
	CountryCode string `json:"countryCode"`
}

type PortStatus struct {
	State            string `json:"state"` // SUBMITTED | PENDING | APPROVED | ACTIVATED | REJECTED
	RejectionReason string `json:"rejectionReason,omitempty"`
	ETA             string `json:"eta,omitempty"`
}

type Provider interface {
	Name() string
	Search(ctx context.Context, q SearchQuery) ([]AvailableNumber, error)
	Purchase(ctx context.Context, address, providerRef string) (*PurchaseResult, error)
	StartPortIn(ctx context.Context, address string, loaURL string, currentCarrier string) (PortStatus, error)
	CheckPort(ctx context.Context, address string) (PortStatus, error)
	Release(ctx context.Context, providerID string) error
}

// Registry indexes providers by name.
type Registry struct {
	providers map[string]Provider
}

func NewRegistry() *Registry { return &Registry{providers: map[string]Provider{}} }

func (r *Registry) Register(p Provider) { r.providers[p.Name()] = p }

func (r *Registry) Get(name string) (Provider, error) {
	p, ok := r.providers[name]
	if !ok {
		return nil, errors.New("unknown provider: " + name)
	}
	return p, nil
}

func (r *Registry) Names() []string {
	out := make([]string, 0, len(r.providers))
	for k := range r.providers {
		out = append(out, k)
	}
	return out
}
