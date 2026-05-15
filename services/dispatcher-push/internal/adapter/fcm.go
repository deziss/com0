package adapter

import (
	"context"
	"errors"
	"fmt"
	"strings"

	firebase "firebase.google.com/go/v4"
	"firebase.google.com/go/v4/messaging"
	"google.golang.org/api/option"
)

// FCMAdapter targets Firebase Cloud Messaging using the modern HTTP v1 API
// (legacy server-key endpoint was deprecated in 2024).
type FCMAdapter struct {
	client *messaging.Client
}

func NewFCM(ctx context.Context, credentialsPath, projectID string) (*FCMAdapter, error) {
	cfg := &firebase.Config{ProjectID: projectID}
	app, err := firebase.NewApp(ctx, cfg, option.WithCredentialsFile(credentialsPath))
	if err != nil {
		return nil, fmt.Errorf("firebase app: %w", err)
	}
	mc, err := app.Messaging(ctx)
	if err != nil {
		return nil, fmt.Errorf("firebase messaging: %w", err)
	}
	return &FCMAdapter{client: mc}, nil
}

func (a *FCMAdapter) Name() string          { return "fcm" }
func (a *FCMAdapter) Platforms() []string   { return []string{"ANDROID", "WEB", "IOS"} } // FCM can deliver to APNs too
func (a *FCMAdapter) IsTransient(err error) bool {
	return err != nil && !errors.Is(err, ErrPermanent) && !errors.Is(err, ErrTokenInvalid)
}

func (a *FCMAdapter) Send(ctx context.Context, m *PushMessage) (*SendResult, error) {
	msg := &messaging.Message{
		Token: m.Token,
		Data:  m.Data,
		Notification: &messaging.Notification{
			Title:    m.Title,
			Body:     m.Body,
			ImageURL: m.ImageURL,
		},
		Android: &messaging.AndroidConfig{
			Priority: "high",
			Notification: &messaging.AndroidNotification{
				ChannelID: "default",
				Sound:     m.Sound,
			},
		},
	}
	id, err := a.client.Send(ctx, msg)
	if err == nil {
		return &SendResult{ProviderMessageID: id, StatusCode: 200}, nil
	}
	// Map Firebase error codes to our taxonomy.
	if messaging.IsRegistrationTokenNotRegistered(err) ||
		messaging.IsInvalidArgument(err) ||
		strings.Contains(err.Error(), "not-registered") {
		return &SendResult{TokenInvalid: true}, fmt.Errorf("%w: %v", ErrTokenInvalid, err)
	}
	if messaging.IsQuotaExceeded(err) || messaging.IsUnavailable(err) || messaging.IsInternal(err) {
		return nil, err // transient
	}
	return nil, fmt.Errorf("%w: %v", ErrPermanent, err)
}
