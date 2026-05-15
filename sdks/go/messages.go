package com0

import (
	"context"
	"time"
)

// MessageStatus mirrors the platform's status enum.
type MessageStatus string

const (
	StatusQueued       MessageStatus = "QUEUED"
	StatusScheduled    MessageStatus = "SCHEDULED"
	StatusDispatching  MessageStatus = "DISPATCHING"
	StatusSentToProv   MessageStatus = "SENT_TO_PROVIDER"
	StatusDelivered    MessageStatus = "DELIVERED"
	StatusRead         MessageStatus = "READ"
	StatusClicked      MessageStatus = "CLICKED"
	StatusFailed       MessageStatus = "FAILED"
	StatusExpired      MessageStatus = "EXPIRED"
	StatusCancelled    MessageStatus = "CANCELLED"
	StatusReceived     MessageStatus = "RECEIVED"
	StatusProcessed    MessageStatus = "PROCESSED"
)

// Message is the response shape for a single message.
type Message struct {
	ID            string         `json:"id"`
	Channel       Channel        `json:"channel"`
	Status        MessageStatus  `json:"status"`
	To            string         `json:"toIdentifier,omitempty"`
	From          string         `json:"fromIdentifier,omitempty"`
	Subject       string         `json:"subject,omitempty"`
	CreatedAt     time.Time      `json:"createdAt"`
	UpdatedAt     time.Time      `json:"updatedAt"`
	DeliveredAt   *time.Time     `json:"deliveredAt,omitempty"`
	Cost          *Money         `json:"cost,omitempty"`
}

type Money struct {
	Micros   int64  `json:"micros"`
	Currency string `json:"currency"`
}

// SendMessageInput is the request shape for POST /v1/messages.
//
// At least one of `Body` (raw payload) or `TemplateID` (rendered server-side)
// must be set.
type SendMessageInput struct {
	Channel           Channel        `json:"channel"`
	To                string         `json:"to"`
	From              string         `json:"from,omitempty"`
	TemplateID        string         `json:"templateId,omitempty"`
	TemplateVariables map[string]any `json:"templateVariables,omitempty"`
	Body              map[string]any `json:"body,omitempty"`
	ScheduledFor      *time.Time     `json:"scheduledFor,omitempty"`
	ContactID         string         `json:"contactId,omitempty"`
	Metadata          map[string]any `json:"metadata,omitempty"`

	// IdempotencyKey, when set, is sent as the Idempotency-Key header. Two
	// concurrent or repeat calls with the same key resolve to the same
	// Message — useful for safely retrying after a network blip.
	IdempotencyKey string `json:"-"`
}

// MessagesResource is the type used to access the messages API.
type MessagesResource struct{ c *Client }

func (r *MessagesResource) Send(ctx context.Context, input *SendMessageInput) (*Message, error) {
	out := &Message{}
	if err := r.c.do(ctx, requestOpts{
		method:         "POST",
		path:           "/v1/messages",
		body:           input,
		idempotencyKey: input.IdempotencyKey,
	}, out); err != nil {
		return nil, err
	}
	return out, nil
}

// BatchResult mirrors the response shape of POST /v1/messages/batch.
type BatchResult struct {
	Count   int `json:"count"`
	Results []struct {
		OK    bool   `json:"ok"`
		ID    string `json:"id,omitempty"`
		Error string `json:"error,omitempty"`
	} `json:"results"`
}

func (r *MessagesResource) SendBatch(ctx context.Context, msgs []SendMessageInput) (*BatchResult, error) {
	out := &BatchResult{}
	if err := r.c.do(ctx, requestOpts{
		method: "POST",
		path:   "/v1/messages/batch",
		body:   map[string]any{"messages": msgs},
	}, out); err != nil {
		return nil, err
	}
	return out, nil
}

func (r *MessagesResource) Get(ctx context.Context, id string) (*Message, error) {
	out := &Message{}
	if err := r.c.do(ctx, requestOpts{method: "GET", path: "/v1/messages/" + id}, out); err != nil {
		return nil, err
	}
	return out, nil
}

func (r *MessagesResource) Cancel(ctx context.Context, id, reason string) error {
	return r.c.do(ctx, requestOpts{
		method: "POST",
		path:   "/v1/messages/" + id + "/cancel",
		body:   map[string]any{"reason": reason},
	}, nil)
}
