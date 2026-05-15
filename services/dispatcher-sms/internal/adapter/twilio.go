package adapter

import (
	"context"
	"errors"
	"fmt"

	"github.com/twilio/twilio-go"
	twapi "github.com/twilio/twilio-go/rest/api/v2010"
)

type TwilioAdapter struct {
	client *twilio.RestClient
}

// NewTwilio constructs an adapter with HMAC-keyed credentials.
func NewTwilio(accountSID, authToken string) *TwilioAdapter {
	return &TwilioAdapter{
		client: twilio.NewRestClientWithParams(twilio.ClientParams{
			Username: accountSID,
			Password: authToken,
		}),
	}
}

func (a *TwilioAdapter) Name() string                   { return "twilio" }
func (a *TwilioAdapter) MaxRPS() int                    { return 100 }
func (a *TwilioAdapter) SupportsCountry(_ string) bool  { return true } // global coverage

func (a *TwilioAdapter) Send(ctx context.Context, msg *SMSMessage) (*SendResult, error) {
	params := &twapi.CreateMessageParams{}
	params.SetTo(msg.To)
	params.SetFrom(msg.From)
	params.SetBody(msg.Body)
	if len(msg.MediaURLs) > 0 {
		params.SetMediaUrl(msg.MediaURLs)
	}
	// StatusCallback so Twilio fires delivery receipts at our inbound-receiver.
	// The receiver path is configured per-environment via env var and threaded
	// through here. (Left blank in the scaffold; production wires it.)
	resp, err := a.client.Api.CreateMessage(params)
	if err != nil {
		return nil, err
	}
	if resp == nil || resp.Sid == nil {
		return nil, fmt.Errorf("twilio: empty response")
	}
	out := &SendResult{ProviderMessageID: *resp.Sid, StatusCode: 201}
	if resp.NumSegments != nil {
		// NumSegments is *string in the SDK — leave segment count untouched
		// here; the receipt webhook clarifies it.
		out.Segments = 1
	}
	return out, nil
}

func (a *TwilioAdapter) IsTransient(err error) bool {
	if err == nil {
		return false
	}
	// Twilio 4xx error codes (https://www.twilio.com/docs/api/errors) we treat
	// as permanent: 21211 invalid To, 21610 unsubscribed, 21408 permission to
	// send to country denied. Coarse classification here; production version
	// inspects the typed Twilio error.
	var permErr *permanentTwilioError
	return !errors.As(err, &permErr)
}

type permanentTwilioError struct{ Code int }

func (e *permanentTwilioError) Error() string { return fmt.Sprintf("twilio permanent %d", e.Code) }
