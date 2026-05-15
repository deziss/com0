package adapter

import (
	"context"
	"errors"
	"fmt"

	"github.com/twilio/twilio-go"
	twapi "github.com/twilio/twilio-go/rest/api/v2010"
)

// TwilioVoiceAdapter places outbound calls via the Programmable Voice REST API.
type TwilioVoiceAdapter struct {
	client *twilio.RestClient
}

func NewTwilio(accountSID, authToken string) *TwilioVoiceAdapter {
	return &TwilioVoiceAdapter{
		client: twilio.NewRestClientWithParams(twilio.ClientParams{
			Username: accountSID,
			Password: authToken,
		}),
	}
}

func (a *TwilioVoiceAdapter) Name() string { return "twilio_voice" }

func (a *TwilioVoiceAdapter) PlaceCall(ctx context.Context, c *VoiceCall) (*SendResult, error) {
	if c.FlowURL == "" {
		return nil, fmt.Errorf("%w: flow URL required", ErrPermanent)
	}
	params := &twapi.CreateCallParams{}
	params.SetTo(c.To)
	params.SetFrom(c.From)
	params.SetUrl(c.FlowURL)
	if c.StatusCallbackURL != "" {
		params.SetStatusCallback(c.StatusCallbackURL)
		params.SetStatusCallbackMethod("POST")
		params.SetStatusCallbackEvent([]string{"initiated", "ringing", "answered", "completed"})
	}
	if c.MachineDetection {
		params.SetMachineDetection("Enable")
	}

	resp, err := a.client.Api.CreateCall(params)
	if err != nil {
		return nil, err
	}
	if resp == nil || resp.Sid == nil {
		return nil, fmt.Errorf("twilio: empty response")
	}
	return &SendResult{ProviderCallID: *resp.Sid, StatusCode: 201}, nil
}

func (a *TwilioVoiceAdapter) IsTransient(err error) bool {
	if err == nil {
		return false
	}
	return !errors.Is(err, ErrPermanent)
}
