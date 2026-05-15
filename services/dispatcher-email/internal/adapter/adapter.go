package adapter

import (
	"context"
	"errors"
	"fmt"
)

// EmailMessage is the adapter-level representation of an outbound email,
// after rendering the template and resolving sender identity.
type EmailMessage struct {
	From        string
	FromName    string
	To          []string
	Cc          []string
	Bcc         []string
	ReplyTo     string
	Subject     string
	HTMLBody    string
	TextBody    string
	Headers     map[string]string
	Attachments []Attachment
	// Metadata propagated to the provider for tracking webhooks.
	MessageID string
	TenantID  string
	ProjectID string
}

type Attachment struct {
	Filename    string
	ContentType string
	Content     []byte
	Inline      bool
	ContentID   string
}

// SendResult is what every adapter returns on a successful enqueue with the
// upstream provider. The actual delivery confirmation arrives via the
// provider's webhook into inbound-receiver.
type SendResult struct {
	ProviderMessageID string
	StatusCode        int
	RawResponse       string
}

// EmailAdapter is the single interface every email provider implements.
// Adding a new provider = drop a file in this package + register a factory.
type EmailAdapter interface {
	Name() string
	Send(ctx context.Context, msg *EmailMessage) (*SendResult, error)
	// MaxRPS is the upstream rate limit the dispatcher will respect.
	MaxRPS() int
	// IsTransient reports whether an error from this adapter is worth
	// retrying (network blip, 5xx, throttle) vs permanent (bad recipient).
	IsTransient(err error) bool
}

// ErrPermanent flags a non-retryable failure (invalid recipient, etc.).
var ErrPermanent = errors.New("permanent send failure")

// Registry holds the active provider adapters keyed by their Name().
type Registry struct {
	adapters map[string]EmailAdapter
}

func NewRegistry() *Registry {
	return &Registry{adapters: make(map[string]EmailAdapter)}
}

func (r *Registry) Register(a EmailAdapter) {
	r.adapters[a.Name()] = a
}

func (r *Registry) Get(name string) (EmailAdapter, error) {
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
