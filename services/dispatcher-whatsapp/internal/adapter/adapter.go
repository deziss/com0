// Package adapter — WhatsApp send adapter abstraction.
//
// Note that WhatsApp's HSM (template) flow is intentionally first-class here:
// the most common production use case is sending a pre-approved template
// (like an OTP or shipping notification) — Meta's API differs significantly
// between freeform and template sends, so the adapter accepts both shapes.
package adapter

import (
	"context"
	"errors"
	"fmt"
)

type WhatsAppMessage struct {
	From string // WABA phone number id (Meta) or sender (360dialog)
	To   string // E.164 destination

	// Freeform body — only allowed inside the 24h customer-care window.
	Text string

	// Template send (HSM). When non-nil, Text is ignored.
	Template *Template

	// Optional media for `image | document | audio | video` messages.
	Media *Media

	// Internal correlation.
	MessageID string
	TenantID  string
	ProjectID string
}

// Template mirrors the Meta Cloud API "template" object.
type Template struct {
	Name       string
	LanguageBCP47 string
	Components []TemplateComponent
}

type TemplateComponent struct {
	Type       string                   // "header" | "body" | "button"
	SubType    string                   // for button: "url" | "quick_reply"
	Index      *int                     // for button
	Parameters []TemplateParameter
}

type TemplateParameter struct {
	Type    string // "text" | "currency" | "date_time" | "image" | "document"
	Text    string
	Image   string // url
}

type Media struct {
	Kind     string // "image" | "document" | "audio" | "video"
	URL      string
	Caption  string
	Filename string
}

type SendResult struct {
	ProviderMessageID string
	StatusCode        int
	RawResponse       string
}

type Adapter interface {
	Name() string
	Send(ctx context.Context, msg *WhatsAppMessage) (*SendResult, error)
	MaxRPS() int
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
