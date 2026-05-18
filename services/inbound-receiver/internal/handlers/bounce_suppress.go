package handlers

// Bounce / complaint → suppression auto-wiring.
//
// SES and SendGrid both POST webhook events for hard bounces and spam
// complaints. The control-plane suppression list already exists; this
// handler closes the loop by listening for those events and POSTing
// each victim address straight into ``POST /v1/.../suppression`` so
// the dispatcher's pre-flight check refuses to send again.
//
// We auto-add only on:
//   • Hard bounces (5xx-class SMTP, "Permanent" SES code).
//   • Spam complaints (CFB / ARF report).
//
// Soft bounces, deferrals, and out-of-office replies are NOT
// auto-suppressed — those are transient and the existing retry policy
// handles them. Likewise we don't auto-add bulk newsletters or
// "unsubscribe" replies; those land in the inbox for a human to
// disposition.

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"go.uber.org/zap"
)

// SuppressionClient talks to the control plane. The constructor wires
// in the service-to-service JWT so the call is auth'd as the platform.
type SuppressionClient struct {
	endpoint string
	bearer   string
	http     *http.Client
	log      *zap.Logger
}

func NewSuppressionClient(endpoint, bearer string, log *zap.Logger) *SuppressionClient {
	return &SuppressionClient{
		endpoint: strings.TrimRight(endpoint, "/"),
		bearer:   bearer,
		http:     &http.Client{Timeout: 10 * time.Second},
		log:      log,
	}
}

// Reason buckets that map to our SuppressionEntry.reason column.
const (
	ReasonHardBounce = "HARD_BOUNCE"
	ReasonComplaint  = "SPAM_COMPLAINT"
)

// Suppress posts a single (channel, identifier, reason) tuple.
// Idempotent on the server side via the unique index on
// (tenant_id, project_id, channel, lower(identifier)).
func (c *SuppressionClient) Suppress(
	ctx context.Context,
	tenantID, projectID, channel, identifier, reason, note, source string,
) error {
	url := fmt.Sprintf(
		"%s/v1/tenants/%s/projects/%s/suppression",
		c.endpoint, tenantID, projectID,
	)
	body := map[string]any{
		"channel":    channel,
		"identifier": identifier,
		"reason":     reason,
		"note":       note,
		"source":     source,
	}
	payload, _ := json.Marshal(body)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+c.bearer)
	req.Header.Set("Content-Type", "application/json")
	// Idempotency-Key so a re-delivered webhook doesn't double-add.
	req.Header.Set("Idempotency-Key", fmt.Sprintf("suppress:%s:%s:%s:%s", tenantID, projectID, channel, lower(identifier)))

	resp, err := c.http.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 400 {
		raw, _ := io.ReadAll(resp.Body)
		return fmt.Errorf("suppress %d: %s", resp.StatusCode, raw)
	}
	c.log.Info("suppression auto-added",
		zap.String("tenant", tenantID), zap.String("channel", channel),
		zap.String("identifier", identifier), zap.String("reason", reason))
	return nil
}

// SES wire shape (subset we care about).
type sesNotification struct {
	NotificationType string `json:"notificationType"` // Bounce | Complaint | Delivery
	Bounce           struct {
		BounceType        string `json:"bounceType"`       // Permanent | Transient | Undetermined
		BouncedRecipients []struct {
			EmailAddress string `json:"emailAddress"`
		} `json:"bouncedRecipients"`
	} `json:"bounce"`
	Complaint struct {
		ComplainedRecipients []struct {
			EmailAddress string `json:"emailAddress"`
		} `json:"complainedRecipients"`
		ComplaintFeedbackType string `json:"complaintFeedbackType"`
	} `json:"complaint"`
	Mail struct {
		Tags map[string][]string `json:"tags"`
	} `json:"mail"`
}

// HandleSESEvent decodes an SES SNS-delivered notification and posts to
// suppression. Caller is responsible for SNS signature verification
// (lives in handlers/ses_sns.go).
func (c *SuppressionClient) HandleSESEvent(ctx context.Context, payload []byte) error {
	var evt sesNotification
	if err := json.Unmarshal(payload, &evt); err != nil {
		return fmt.Errorf("ses event parse: %w", err)
	}
	tenantID := firstTag(evt.Mail.Tags, "com0_tenant")
	projectID := firstTag(evt.Mail.Tags, "com0_project")
	if tenantID == "" || projectID == "" {
		c.log.Warn("ses event missing tenant/project tags — skipping",
			zap.String("type", evt.NotificationType))
		return nil
	}

	switch evt.NotificationType {
	case "Bounce":
		if evt.Bounce.BounceType != "Permanent" {
			return nil // soft bounce — don't auto-add
		}
		for _, r := range evt.Bounce.BouncedRecipients {
			_ = c.Suppress(ctx, tenantID, projectID, "EMAIL", r.EmailAddress,
				ReasonHardBounce, "auto-added from SES hard bounce", "ses")
		}
	case "Complaint":
		for _, r := range evt.Complaint.ComplainedRecipients {
			_ = c.Suppress(ctx, tenantID, projectID, "EMAIL", r.EmailAddress,
				ReasonComplaint,
				"auto-added from SES complaint ("+evt.Complaint.ComplaintFeedbackType+")",
				"ses")
		}
	}
	return nil
}

// SendGrid event payload. SendGrid posts an *array* of events per call.
type sgEvent struct {
	Event        string `json:"event"` // bounce | spamreport | dropped | ...
	Email        string `json:"email"`
	Type         string `json:"type"`  // "blocked" | "bounce" — when event=bounce
	Reason       string `json:"reason"`
	Com0Tenant   string `json:"com0_tenant"`   // X-SMTPAPI custom_args
	Com0Project  string `json:"com0_project"`
}

// HandleSendGridEvents iterates the array; one POST per actionable event.
func (c *SuppressionClient) HandleSendGridEvents(ctx context.Context, payload []byte) error {
	var events []sgEvent
	if err := json.Unmarshal(payload, &events); err != nil {
		return fmt.Errorf("sendgrid event parse: %w", err)
	}
	for _, e := range events {
		if e.Com0Tenant == "" || e.Com0Project == "" {
			continue
		}
		switch e.Event {
		case "bounce":
			// SendGrid's "type" tells us hard vs soft. We only suppress
			// permanent (5xx) bounces — soft are transient.
			if !strings.EqualFold(e.Type, "bounce") {
				continue
			}
			_ = c.Suppress(ctx, e.Com0Tenant, e.Com0Project, "EMAIL", e.Email,
				ReasonHardBounce, e.Reason, "sendgrid")
		case "spamreport":
			_ = c.Suppress(ctx, e.Com0Tenant, e.Com0Project, "EMAIL", e.Email,
				ReasonComplaint, "marked as spam", "sendgrid")
		}
	}
	return nil
}

// ---- helpers ------------------------------------------------------------

func firstTag(tags map[string][]string, key string) string {
	if vs, ok := tags[key]; ok && len(vs) > 0 {
		return vs[0]
	}
	return ""
}

func lower(s string) string { return strings.ToLower(s) }
