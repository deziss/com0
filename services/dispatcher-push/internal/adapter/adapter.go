// Package adapter — push provider abstraction.
//
// Push is the only channel where we typically *fan out*: one logical "send"
// goes to N device tokens registered to one contact. The dispatcher resolves
// device tokens before calling the adapter; each adapter only knows how to
// send to a single device.
package adapter

import (
	"context"
	"errors"
	"fmt"
	"sort"
)

// PushMessage is the rendered payload that targets a specific device.
type PushMessage struct {
	Token    string // FCM token / APNs device token / web-push subscription endpoint
	Platform string // IOS | ANDROID | WEB | HUAWEI

	Title    string
	Body     string
	ImageURL string
	Sound    string
	Badge    *int
	// Custom data — for FCM `data` payload, APNs custom keys, web-push payload.
	Data map[string]string

	// Action buttons (Android: NotificationAction; iOS: UNNotificationAction).
	Actions []PushAction

	// iOS-specific.
	APNSCategory       string
	APNSThreadID       string
	APNSContentMutable bool
	APNSCriticalSound  bool

	// Internal correlation.
	MessageID string
	TenantID  string
	ProjectID string
}

type PushAction struct {
	ID    string
	Title string
	URL   string
}

type SendResult struct {
	ProviderMessageID string
	StatusCode        int
	// True when the provider reported the device token as invalid — the
	// dispatcher should mark the ContactDevice row as `invalidAt = NOW()` so
	// future sends skip it.
	TokenInvalid bool
}

type Adapter interface {
	Name() string
	Platforms() []string // {"ANDROID","WEB"} for FCM, {"IOS"} for APNs, etc.
	Send(ctx context.Context, m *PushMessage) (*SendResult, error)
	IsTransient(err error) bool
}

var ErrPermanent = errors.New("permanent send failure")
var ErrTokenInvalid = errors.New("device token invalid")

type Registry struct{ adapters map[string]Adapter }

func NewRegistry() *Registry           { return &Registry{adapters: map[string]Adapter{}} }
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

// ForPlatform returns the registered adapter best suited to `platform`.
//
// Several adapters can claim the same platform — FCM claims WEB as well as
// ANDROID, and the dedicated Web Push adapter claims only WEB. Iterating the
// map directly would pick a different one per process start, so selection is
// deterministic and prefers the *most specific* adapter: fewest declared
// platforms first, then name order. A specialist beats a generalist, and a
// generalist still serves the platform when no specialist is registered.
func (r *Registry) ForPlatform(platform string) Adapter {
	var best Adapter
	bestBreadth := 0
	for _, name := range sortedNames(r.adapters) {
		a := r.adapters[name]
		if !supports(a, platform) {
			continue
		}
		breadth := len(a.Platforms())
		if best == nil || breadth < bestBreadth {
			best, bestBreadth = a, breadth
		}
	}
	return best
}

func supports(a Adapter, platform string) bool {
	for _, p := range a.Platforms() {
		if p == platform {
			return true
		}
	}
	return false
}

func sortedNames(m map[string]Adapter) []string {
	out := make([]string, 0, len(m))
	for n := range m {
		out = append(out, n)
	}
	sort.Strings(out)
	return out
}
