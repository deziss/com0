// Amazon SES (Simple Email Service) v2 adapter.
//
// SES is the default email provider for self-host and the lowest-cost
// option for SaaS at our scale. We talk to the v2 API (SendEmail) — the
// v1 API is deprecated and lacks proper configuration-set support.
//
// We sign requests with the SigV4 helper the SDK ships (`config` +
// `service/sesv2`). Connection reuse is via the SDK's default transport
// which is fine at the dispatcher's RPS targets.

package adapter

import (
	"context"
	"errors"
	"fmt"

	awsconfig "github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/service/sesv2"
	sestypes "github.com/aws/aws-sdk-go-v2/service/sesv2/types"
)

type SESAdapter struct {
	client            *sesv2.Client
	configurationSet  string
}

// NewSES bootstraps a client from the default AWS chain (env, profile,
// container role, IRSA). configurationSet is optional — when set, every
// send carries an X-SES-CONFIGURATION-SET header so event publishing
// (bounce/complaint/click/open) routes into the right SNS topic.
func NewSES(ctx context.Context, region, configurationSet string) (*SESAdapter, error) {
	cfg, err := awsconfig.LoadDefaultConfig(ctx, awsconfig.WithRegion(region))
	if err != nil {
		return nil, fmt.Errorf("ses config: %w", err)
	}
	return &SESAdapter{
		client:           sesv2.NewFromConfig(cfg),
		configurationSet: configurationSet,
	}, nil
}

func (a *SESAdapter) Name() string  { return "ses" }
func (a *SESAdapter) MaxRPS() int   { return 14 } // SES default sandbox RPS; production accounts raise via support ticket

func (a *SESAdapter) Send(ctx context.Context, msg *EmailMessage) (*SendResult, error) {
	if len(msg.To) == 0 {
		return nil, errors.New("ses: at least one To recipient is required")
	}
	if msg.HTMLBody == "" && msg.TextBody == "" {
		return nil, errors.New("ses: HTMLBody or TextBody required")
	}
	if len(msg.Attachments) > 0 {
		// Attachments require the raw MIME path (SendEmail with Raw),
		// which our MIME builder writes. Left as a TODO for the
		// scaffold; SendGrid handles attachments today.
		return nil, fmt.Errorf("%w: SES adapter does not support attachments yet", ErrPermanent)
	}

	from := msg.From
	if msg.FromName != "" {
		from = fmt.Sprintf("%s <%s>", msg.FromName, msg.From)
	}

	content := &sestypes.EmailContent{
		Simple: &sestypes.Message{
			Subject: &sestypes.Content{Data: ptr(msg.Subject)},
			Body:    &sestypes.Body{},
		},
	}
	if msg.HTMLBody != "" {
		content.Simple.Body.Html = &sestypes.Content{Data: ptr(msg.HTMLBody)}
	}
	if msg.TextBody != "" {
		content.Simple.Body.Text = &sestypes.Content{Data: ptr(msg.TextBody)}
	}

	in := &sesv2.SendEmailInput{
		FromEmailAddress: ptr(from),
		Destination: &sestypes.Destination{
			ToAddresses:  msg.To,
			CcAddresses:  msg.Cc,
			BccAddresses: msg.Bcc,
		},
		Content: content,
	}
	if msg.ReplyTo != "" {
		in.ReplyToAddresses = []string{msg.ReplyTo}
	}
	if a.configurationSet != "" {
		in.ConfigurationSetName = ptr(a.configurationSet)
	}
	// Headers: SES supports custom headers via the Raw path or via
	// SendEmailContent.Simple.Headers (preview). We surface the message
	// id so downstream webhooks can correlate.
	in.EmailTags = []sestypes.MessageTag{
		{Name: ptr("com0-message-id"), Value: ptr(msg.MessageID)},
		{Name: ptr("com0-tenant-id"), Value: ptr(msg.TenantID)},
	}

	out, err := a.client.SendEmail(ctx, in)
	if err != nil {
		if isSESPermanent(err) {
			return nil, fmt.Errorf("%w: %v", ErrPermanent, err)
		}
		return nil, err
	}
	return &SendResult{
		ProviderMessageID: deref(out.MessageId),
		StatusCode:        200,
		RawResponse:       fmt.Sprintf(`{"messageId":%q}`, deref(out.MessageId)),
	}, nil
}

func (a *SESAdapter) IsTransient(err error) bool {
	if err == nil {
		return false
	}
	return !errors.Is(err, ErrPermanent)
}

// ---------- helpers -----------------------------------------------------

func isSESPermanent(err error) bool {
	if err == nil {
		return false
	}
	// SES returns typed errors via the SDK; for the common permanent
	// cases we match on the message rather than importing every error
	// type — keeps the import surface small.
	msg := err.Error()
	for _, marker := range []string{
		"MessageRejected",
		"MailFromDomainNotVerifiedException",
		"AccountSendingPausedException",
		"InvalidParameterValue",
	} {
		if contains(msg, marker) {
			return true
		}
	}
	return false
}

func contains(haystack, needle string) bool {
	if len(needle) == 0 || len(haystack) < len(needle) {
		return false
	}
	for i := 0; i+len(needle) <= len(haystack); i++ {
		if haystack[i:i+len(needle)] == needle {
			return true
		}
	}
	return false
}

func ptr(s string) *string { return &s }
func deref(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}
