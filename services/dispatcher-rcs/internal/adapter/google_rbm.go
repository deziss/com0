// Google RBM (RCS Business Messaging) adapter.
//
// We talk to the v1 REST API at rcsbusinessmessaging.googleapis.com.
// Auth is OAuth2 service-account — the credentials JSON is mounted as a
// k8s secret in production. The v1 client lib (`google.golang.org/api`)
// handles token refresh and retries 5xx with exp backoff for free.
//
// Two endpoints we use:
//   phones.getCapabilities → REACHABLE / UNREACHABLE per handset
//   phones.agentMessages.create → send text / rich card / carousel

package adapter

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	"google.golang.org/api/option"
	"google.golang.org/api/transport/http"
)

type GoogleRBM struct {
	agentID string
	client  rbmHTTP
	base    string
}

// rbmHTTP is the minimal subset of an HTTP client we use — kept as an
// interface so tests can plug in a fake without google.golang.org/api.
type rbmHTTP interface {
	PostJSON(ctx context.Context, url string, body any) ([]byte, int, error)
	GetJSON(ctx context.Context, url string) ([]byte, int, error)
}

func NewGoogleRBM(ctx context.Context, agentID, credsPath string) (*GoogleRBM, error) {
	if agentID == "" {
		return nil, errors.New("agentID required")
	}
	opts := []option.ClientOption{
		option.WithScopes("https://www.googleapis.com/auth/rcsbusinessmessaging"),
	}
	if credsPath != "" {
		opts = append(opts, option.WithCredentialsFile(credsPath))
	}
	hc, _, err := http.NewClient(ctx, opts...)
	if err != nil {
		return nil, fmt.Errorf("rbm: %w", err)
	}
	return &GoogleRBM{
		agentID: agentID,
		client:  &realRBMHTTP{hc: hc},
		base:    "https://rcsbusinessmessaging.googleapis.com/v1",
	}, nil
}

func (g *GoogleRBM) Name() string { return "google-rbm" }

func (g *GoogleRBM) Capability(ctx context.Context, recipient string) (Capability, error) {
	url := fmt.Sprintf("%s/phones/%s/capabilities?requestId=%s&agentId=%s",
		g.base, recipient, recipient, g.agentID)
	body, status, err := g.client.GetJSON(ctx, url)
	if err != nil {
		return Capability{Reachability: "UNKNOWN"}, err
	}
	if status == 404 {
		// 404 means the handset has never opted into RCS.
		return Capability{Supported: false, Reachability: "UNREACHABLE"}, nil
	}
	if status >= 400 {
		return Capability{Reachability: "UNKNOWN"},
			fmt.Errorf("rbm capability http %d: %s", status, truncate(string(body), 280))
	}
	var doc struct {
		Features []string `json:"features"`
	}
	_ = json.Unmarshal(body, &doc)
	return Capability{
		Supported:    len(doc.Features) > 0,
		Features:     doc.Features,
		Reachability: "REACHABLE",
	}, nil
}

func (g *GoogleRBM) Send(ctx context.Context, msg *RCSMessage) (*SendResult, error) {
	if msg.To == "" {
		return nil, errors.New("rbm: To is required")
	}
	url := fmt.Sprintf("%s/phones/%s/agentMessages?messageId=%s&agentId=%s",
		g.base, msg.To, msg.MessageID, g.agentID)
	payload := buildPayload(msg)
	body, status, err := g.client.PostJSON(ctx, url, payload)
	if err != nil {
		return nil, err
	}
	if status >= 400 {
		// 400/404 → permanent (bad payload or unreachable recipient).
		if status == 400 || status == 404 {
			return nil, fmt.Errorf("%w: rbm http %d: %s", ErrPermanent, status, truncate(string(body), 280))
		}
		if status == 409 {
			// 409 = already sent (idempotency replay).
			return &SendResult{ProviderMessageID: msg.MessageID, StatusCode: status, RawResponse: truncate(string(body), 1024)}, nil
		}
		return nil, fmt.Errorf("rbm http %d: %s", status, truncate(string(body), 280))
	}
	var doc struct {
		Name string `json:"name"` // "phones/+15551234567/agentMessages/abc123"
	}
	_ = json.Unmarshal(body, &doc)
	return &SendResult{
		ProviderMessageID: doc.Name,
		StatusCode:        status,
		RawResponse:       truncate(string(body), 1024),
	}, nil
}

func (g *GoogleRBM) IsTransient(err error) bool {
	if err == nil {
		return false
	}
	return !errors.Is(err, ErrPermanent)
}

// buildPayload converts our internal RCSMessage into the RBM wire shape.
// The carousel case requires ≥2 cards; we coerce single-card sends into
// the standaloneCard shape RBM expects.
func buildPayload(msg *RCSMessage) map[string]any {
	// Plain text path.
	if len(msg.Cards) == 0 && msg.Text != "" {
		body := map[string]any{
			"messageId": msg.MessageID,
			"contentMessage": map[string]any{
				"text": msg.Text,
			},
		}
		if len(msg.Suggestions) > 0 {
			body["contentMessage"].(map[string]any)["suggestions"] = renderSuggestions(msg.Suggestions)
		}
		return body
	}

	// One card → standalone.
	if len(msg.Cards) == 1 {
		return map[string]any{
			"messageId": msg.MessageID,
			"contentMessage": map[string]any{
				"richCard": map[string]any{
					"standaloneCard": map[string]any{
						"cardContent": renderCard(msg.Cards[0]),
					},
				},
			},
		}
	}

	// Carousel.
	cards := make([]map[string]any, 0, len(msg.Cards))
	for _, c := range msg.Cards {
		cards = append(cards, map[string]any{"cardContent": renderCard(c)})
	}
	return map[string]any{
		"messageId": msg.MessageID,
		"contentMessage": map[string]any{
			"richCard": map[string]any{
				"carouselCard": map[string]any{
					"cardWidth":    "MEDIUM",
					"cardContents": cards,
				},
			},
		},
	}
}

func renderCard(c RichCard) map[string]any {
	out := map[string]any{
		"title":       c.Title,
		"description": c.Description,
	}
	if c.ImageURL != "" {
		out["media"] = map[string]any{
			"height": "MEDIUM",
			"contentInfo": map[string]any{
				"fileUrl":           c.ImageURL,
				"forceRefresh":      false,
			},
		}
	}
	if len(c.Suggestions) > 0 {
		out["suggestions"] = renderSuggestions(c.Suggestions)
	}
	return out
}

func renderSuggestions(in []Suggestion) []map[string]any {
	out := make([]map[string]any, 0, len(in))
	for _, s := range in {
		switch s.Kind {
		case "ACTION_OPEN_URL":
			out = append(out, map[string]any{
				"action": map[string]any{
					"text":       s.Text,
					"postbackData": s.Payload,
					"openUrlAction": map[string]any{"url": s.Payload},
				},
			})
		case "ACTION_DIAL":
			out = append(out, map[string]any{
				"action": map[string]any{
					"text":       s.Text,
					"postbackData": s.Payload,
					"dialAction": map[string]any{"phoneNumber": s.Payload},
				},
			})
		default:
			out = append(out, map[string]any{
				"reply": map[string]any{
					"text":       s.Text,
					"postbackData": s.Payload,
				},
			})
		}
	}
	return out
}

// ---------- HTTP helpers ------------------------------------------------

type realRBMHTTP struct{ hc httpDoer }

type httpDoer interface {
	Do(req *httpRequest) (*httpResponse, error)
}

// Aliased to keep this file self-contained without importing net/http
// twice (already imported via google.golang.org/api/transport/http).
// The actual `hc` is *net/http.Client from the google library.

func (r *realRBMHTTP) PostJSON(ctx context.Context, url string, body any) ([]byte, int, error) {
	return doJSON(ctx, r.hc, "POST", url, body)
}
func (r *realRBMHTTP) GetJSON(ctx context.Context, url string) ([]byte, int, error) {
	return doJSON(ctx, r.hc, "GET", url, nil)
}

// doJSON is parameterised over a real *http.Client; we use a tiny shim
// so the test fake can implement just two methods.
type httpRequest = doJSONRequest
type httpResponse = doJSONResponse
type doJSONRequest struct{ Body []byte; Method, URL string }
type doJSONResponse struct{ Status int; Body []byte }

func doJSON(ctx context.Context, hc httpDoer, method, url string, body any) ([]byte, int, error) {
	var b []byte
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return nil, 0, err
		}
		b = raw
	}
	res, err := hc.Do(&doJSONRequest{Body: b, Method: method, URL: url})
	if err != nil {
		return nil, 0, err
	}
	return res.Body, res.Status, nil
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n] + "…"
}
