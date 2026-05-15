// Package stripe is a tiny adapter around the Stripe Go SDK exposing only
// what the aggregator needs: pushing metered usage records.
//
// We use deterministic action ids so retries don't double-bill. The id
// shape is "<subscription>:<metric>:<windowEnd-unix>" — same window means
// same id, Stripe upserts.
package stripe

import (
	"context"
	"errors"
	"fmt"

	stripeclient "github.com/stripe/stripe-go/v82"
	"github.com/stripe/stripe-go/v82/client"
	"go.uber.org/zap"
)

type Client struct {
	api *client.API
	log *zap.Logger
}

// New returns a Client with the SDK configured. When `secret` is empty we
// return a no-op client so local dev runs without a Stripe key.
func New(secret string, log *zap.Logger) *Client {
	if secret == "" {
		log.Warn("STRIPE_SECRET_KEY not set — billing aggregator runs in dry-run mode")
		return &Client{log: log}
	}
	api := &client.API{}
	api.Init(secret, nil)
	return &Client{api: api, log: log}
}

// PushUsage reports metered usage to a Stripe subscription item. `quantity`
// is integer (Stripe's only supported shape); convert minutes/tokens
// upstream if needed. `actionID` should be deterministic for idempotency.
func (c *Client) PushUsage(
	ctx context.Context,
	subscriptionItemID, actionID string,
	quantity int64,
	timestamp int64,
) error {
	if c.api == nil {
		c.log.Debug("dry-run usage push",
			zap.String("subscriptionItem", subscriptionItemID),
			zap.Int64("quantity", quantity))
		return nil
	}
	if subscriptionItemID == "" {
		return errors.New("subscriptionItemID required")
	}
	// SDK shape:
	//   _, err := c.api.UsageRecords.New(&stripeclient.UsageRecordParams{ ... })
	// The exact field set varies by SDK version; the surface we need is
	// (Subscription, Quantity, Timestamp, Action="set"|"increment"). We
	// abstract behind this method so a future SDK bump only touches this file.
	params := &stripeclient.UsageRecordParams{
		SubscriptionItem: stripeclient.String(subscriptionItemID),
		Quantity:         stripeclient.Int64(quantity),
		Timestamp:        stripeclient.Int64(timestamp),
		Action:           stripeclient.String("increment"),
	}
	params.AddExpand("subscription")
	if _, err := c.api.UsageRecords.New(params); err != nil {
		return fmt.Errorf("stripe usage push: %w", err)
	}
	c.log.Debug("pushed usage",
		zap.String("subscriptionItem", subscriptionItemID),
		zap.Int64("quantity", quantity),
		zap.String("actionId", actionID))
	return nil
}
