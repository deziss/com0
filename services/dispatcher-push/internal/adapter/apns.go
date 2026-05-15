package adapter

import (
	"context"
	"errors"
	"fmt"

	"github.com/sideshow/apns2"
	"github.com/sideshow/apns2/payload"
	"github.com/sideshow/apns2/token"
)

// APNSAdapter targets Apple's HTTP/2 Push Notification Service using
// token-based auth (signed JWT with the team's P8 key).
type APNSAdapter struct {
	client     *apns2.Client
	bundleID   string
}

func NewAPNS(authKeyP8, keyID, teamID, bundleID string, production bool) (*APNSAdapter, error) {
	authKey, err := token.AuthKeyFromBytes([]byte(authKeyP8))
	if err != nil {
		return nil, fmt.Errorf("parse auth key: %w", err)
	}
	tk := &token.Token{
		AuthKey: authKey,
		KeyID:   keyID,
		TeamID:  teamID,
	}
	cl := apns2.NewTokenClient(tk)
	if production {
		cl = cl.Production()
	} else {
		cl = cl.Development()
	}
	return &APNSAdapter{client: cl, bundleID: bundleID}, nil
}

func (a *APNSAdapter) Name() string          { return "apns" }
func (a *APNSAdapter) Platforms() []string   { return []string{"IOS"} }
func (a *APNSAdapter) IsTransient(err error) bool {
	return err != nil && !errors.Is(err, ErrPermanent) && !errors.Is(err, ErrTokenInvalid)
}

func (a *APNSAdapter) Send(ctx context.Context, m *PushMessage) (*SendResult, error) {
	p := payload.NewPayload().AlertTitle(m.Title).AlertBody(m.Body)
	if m.Sound != "" {
		p = p.Sound(m.Sound)
	}
	if m.Badge != nil {
		p = p.Badge(*m.Badge)
	}
	if m.APNSCategory != "" {
		p = p.Category(m.APNSCategory)
	}
	if m.APNSThreadID != "" {
		p = p.ThreadID(m.APNSThreadID)
	}
	if m.APNSContentMutable {
		p = p.MutableContent()
	}
	for k, v := range m.Data {
		p = p.Custom(k, v)
	}
	notification := &apns2.Notification{
		DeviceToken: m.Token,
		Topic:       a.bundleID,
		Payload:     p,
	}

	res, err := a.client.PushWithContext(ctx, notification)
	if err != nil {
		return nil, err
	}
	if res.Sent() {
		return &SendResult{ProviderMessageID: res.ApnsID, StatusCode: res.StatusCode}, nil
	}
	// Token-related rejections — mark for cleanup.
	switch res.Reason {
	case apns2.ReasonBadDeviceToken,
		apns2.ReasonUnregistered,
		apns2.ReasonDeviceTokenNotForTopic:
		return &SendResult{TokenInvalid: true, StatusCode: res.StatusCode},
			fmt.Errorf("%w: %s", ErrTokenInvalid, res.Reason)
	}
	if res.StatusCode >= 500 {
		return nil, fmt.Errorf("apns %d: %s", res.StatusCode, res.Reason) // transient
	}
	return nil, fmt.Errorf("%w: apns %d: %s", ErrPermanent, res.StatusCode, res.Reason)
}
