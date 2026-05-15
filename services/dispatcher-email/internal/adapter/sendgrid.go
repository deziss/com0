package adapter

import (
	"context"
	"fmt"

	"github.com/sendgrid/sendgrid-go"
	"github.com/sendgrid/sendgrid-go/helpers/mail"
)

type SendGridAdapter struct {
	client *sendgrid.Client
}

func NewSendGrid(apiKey string) *SendGridAdapter {
	return &SendGridAdapter{client: sendgrid.NewSendClient(apiKey)}
}

func (a *SendGridAdapter) Name() string { return "sendgrid" }
func (a *SendGridAdapter) MaxRPS() int  { return 100 }

func (a *SendGridAdapter) Send(ctx context.Context, msg *EmailMessage) (*SendResult, error) {
	from := mail.NewEmail(msg.FromName, msg.From)
	m := mail.NewV3Mail()
	m.SetFrom(from)
	m.Subject = msg.Subject

	personalization := mail.NewPersonalization()
	for _, to := range msg.To {
		personalization.AddTos(mail.NewEmail("", to))
	}
	for _, cc := range msg.Cc {
		personalization.AddCCs(mail.NewEmail("", cc))
	}
	m.AddPersonalizations(personalization)

	if msg.TextBody != "" {
		m.AddContent(mail.NewContent("text/plain", msg.TextBody))
	}
	if msg.HTMLBody != "" {
		m.AddContent(mail.NewContent("text/html", msg.HTMLBody))
	}
	for k, v := range msg.Headers {
		m.SetHeader(k, v)
	}
	// Tag with internal id so SendGrid event webhook can map back.
	m.AddCustomArg("com0_message_id", msg.MessageID)
	m.AddCustomArg("com0_tenant_id", msg.TenantID)

	resp, err := a.client.SendWithContext(ctx, m)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode >= 400 {
		return nil, fmt.Errorf("sendgrid status %d: %s", resp.StatusCode, resp.Body)
	}
	providerMsgID := resp.Headers["X-Message-Id"]
	id := ""
	if len(providerMsgID) > 0 {
		id = providerMsgID[0]
	}
	return &SendResult{ProviderMessageID: id, StatusCode: resp.StatusCode, RawResponse: resp.Body}, nil
}

func (a *SendGridAdapter) IsTransient(err error) bool {
	// Naive: assume yes unless the error mentions a 4xx; production version
	// inspects status code from the response.
	return err != nil
}
