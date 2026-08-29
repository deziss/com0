package adapter

import (
	"context"
	"fmt"
	"strings"

	"github.com/twilio/twilio-go"
	twapi "github.com/twilio/twilio-go/rest/api/v2010"
)

// TwilioWAAdapter sends WhatsApp messages via Twilio's WhatsApp sandbox /
// approved sender.  Twilio routes messages to WhatsApp by prefixing numbers
// with "whatsapp:" — the upstream carrier connection is managed by Twilio.
//
// https://www.twilio.com/docs/whatsapp/api
type TwilioWAAdapter struct {
	client *twilio.RestClient
	from   string // whatsapp:+14155238886 (sandbox) or approved business number
}

func NewTwilioWA(accountSID, authToken, fromWhatsAppNumber string) *TwilioWAAdapter {
	return &TwilioWAAdapter{
		from: waPrefix(fromWhatsAppNumber),
		client: twilio.NewRestClientWithParams(twilio.ClientParams{
			Username: accountSID,
			Password: authToken,
		}),
	}
}

// waPrefix ensures a number carries Twilio's "whatsapp:" channel prefix.
// Empty input stays empty so the caller's own validation still applies.
func waPrefix(number string) string {
	if number == "" || strings.HasPrefix(number, "whatsapp:") {
		return number
	}
	return "whatsapp:" + number
}

func (a *TwilioWAAdapter) Name() string { return "twilio_wa" }
func (a *TwilioWAAdapter) MaxRPS() int  { return 80 }

func (a *TwilioWAAdapter) Send(ctx context.Context, msg *WhatsAppMessage) (*SendResult, error) {
	to := waPrefix(msg.To)
	from := a.from
	if msg.From != "" {
		from = waPrefix(msg.From)
	}

	params := &twapi.CreateMessageParams{}
	params.SetTo(to)
	params.SetFrom(from)

	switch {
	case msg.Template != nil:
		// For approved templates, Twilio accepts Content SID or raw body.
		// In production, use Twilio Content API (content_sid + content_variables).
		// Here we fall back to body text for sandbox/testing.
		if len(msg.Template.Components) > 0 {
			for _, c := range msg.Template.Components {
				for _, p := range c.Parameters {
					if p.Text != "" {
						params.SetBody(p.Text)
						break
					}
				}
			}
		}
		if msg.Template.Name != "" && params.Body == nil {
			params.SetBody(msg.Template.Name)
		}
	case msg.Media != nil:
		params.SetMediaUrl([]string{msg.Media.URL})
		if msg.Text != "" {
			params.SetBody(msg.Text)
		}
	default:
		params.SetBody(msg.Text)
	}

	resp, err := a.client.Api.CreateMessage(params)
	if err != nil {
		return nil, fmt.Errorf("twilio_wa: %w", err)
	}
	if resp == nil || resp.Sid == nil {
		return nil, fmt.Errorf("twilio_wa: empty response")
	}
	return &SendResult{ProviderMessageID: *resp.Sid, StatusCode: 201}, nil
}

func (a *TwilioWAAdapter) IsTransient(err error) bool {
	return err != nil && !isTwilioWAPermanent(err)
}

func isTwilioWAPermanent(err error) bool {
	if err == nil {
		return false
	}
	for e := err; e != nil; {
		if e == ErrPermanent {
			return true
		}
		u, ok := e.(interface{ Unwrap() error })
		if !ok {
			return false
		}
		e = u.Unwrap()
	}
	return false
}
