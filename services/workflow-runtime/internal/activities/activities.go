// Package activities holds the I/O primitives a workflow can call.
//
// Activities are Temporal-aware (typed args, deterministic retries). The
// workflow function (worker.RunWorkflow) calls these via
// `workflow.ExecuteActivity` so each is independently retryable + cached
// in the event history.
package activities

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/com0/com0/services/workflow-runtime/internal/store"
	"go.uber.org/zap"
)

type Activities struct {
	store *store.Store
	log   *zap.Logger
	http  *http.Client
}

func New(s *store.Store, log *zap.Logger) *Activities {
	return &Activities{store: s, log: log, http: &http.Client{Timeout: 30 * time.Second}}
}

// SendMessage delegates to the control plane's POST /v1/messages endpoint
// — same path the SDKs hit. Auth uses an internal service token rather
// than a customer API key so workflow runs are attributable to "agent"
// in the audit log.
type SendMessageInput struct {
	APIBase     string         `json:"apiBase"`
	APIKey      string         `json:"apiKey"`
	TenantID    string         `json:"tenantId"`
	Channel     string         `json:"channel"`
	To          string         `json:"to"`
	Body        map[string]any `json:"body"`
	TemplateID  string         `json:"templateId,omitempty"`
	ContactID   string         `json:"contactId,omitempty"`
	IdempKey    string         `json:"idempotencyKey"`
}

type SendMessageOutput struct {
	MessageID string `json:"messageId"`
	Status    string `json:"status"`
}

func (a *Activities) SendMessage(ctx context.Context, in SendMessageInput) (*SendMessageOutput, error) {
	body := map[string]any{"channel": in.Channel, "to": in.To, "body": in.Body}
	if in.TemplateID != "" {
		body["templateId"] = in.TemplateID
	}
	if in.ContactID != "" {
		body["contactId"] = in.ContactID
	}
	buf, _ := json.Marshal(body)
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost,
		strings.TrimRight(in.APIBase, "/")+"/v1/messages",
		strings.NewReader(string(buf)))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+in.APIKey)
	if in.IdempKey != "" {
		req.Header.Set("Idempotency-Key", in.IdempKey)
	}
	resp, err := a.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 400 {
		return nil, fmt.Errorf("send_message %d", resp.StatusCode)
	}
	var out struct {
		ID     string `json:"id"`
		Status string `json:"status"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&out)
	return &SendMessageOutput{MessageID: out.ID, Status: out.Status}, nil
}

type HTTPCallInput struct {
	URL     string            `json:"url"`
	Method  string            `json:"method"`
	Headers map[string]string `json:"headers"`
	Body    any               `json:"body"`
}
type HTTPCallOutput struct {
	Status int             `json:"status"`
	Body   json.RawMessage `json:"body"`
}

func (a *Activities) HTTPCall(ctx context.Context, in HTTPCallInput) (*HTTPCallOutput, error) {
	method := strings.ToUpper(in.Method)
	if method == "" {
		method = "POST"
	}
	var body []byte
	if in.Body != nil {
		body, _ = json.Marshal(in.Body)
	}
	req, _ := http.NewRequestWithContext(ctx, method, in.URL, strings.NewReader(string(body)))
	for k, v := range in.Headers {
		req.Header.Set(k, v)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := a.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	out := HTTPCallOutput{Status: resp.StatusCode}
	if dec := json.NewDecoder(resp.Body); dec != nil {
		_ = dec.Decode(&out.Body)
	}
	return &out, nil
}

type LookupContactInput struct {
	ProjectID string `json:"projectId"`
	Email     string `json:"email"`
}

func (a *Activities) LookupContact(ctx context.Context, in LookupContactInput) (map[string]any, error) {
	row, err := a.store.LookupContactByEmail(ctx, in.ProjectID, in.Email)
	if err != nil {
		return nil, err
	}
	if row == nil {
		return map[string]any{"found": false}, nil
	}
	row["found"] = true
	return row, nil
}

type UpdateRunStatusInput struct {
	RunID  string         `json:"runId"`
	Status string         `json:"status"` // RUNNING | COMPLETED | FAILED | TIMED_OUT | CANCELLED | AWAITING_SIGNAL
	Output map[string]any `json:"output,omitempty"`
	Error  string         `json:"error,omitempty"`
}

func (a *Activities) UpdateRunStatus(ctx context.Context, in UpdateRunStatusInput) error {
	return a.store.FinishRun(ctx, in.RunID, in.Status, in.Output, in.Error)
}
