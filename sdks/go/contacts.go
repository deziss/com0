package com0

import (
	"context"
	"strconv"
	"time"
)

type Consent struct {
	Email    bool `json:"email"`
	SMS      bool `json:"sms"`
	WhatsApp bool `json:"whatsapp"`
	Push     bool `json:"push"`
	Voice    bool `json:"voice"`
}

type Contact struct {
	ID           string         `json:"id"`
	ExternalID   string         `json:"externalId,omitempty"`
	Email        string         `json:"email,omitempty"`
	PhoneE164    string         `json:"phoneE164,omitempty"`
	WhatsAppE164 string         `json:"whatsappE164,omitempty"`
	FirstName    string         `json:"firstName,omitempty"`
	LastName     string         `json:"lastName,omitempty"`
	Attributes   map[string]any `json:"attributesJson,omitempty"`
	CreatedAt    time.Time      `json:"createdAt"`
	UpdatedAt    time.Time      `json:"updatedAt"`
}

type UpsertContactInput struct {
	ExternalID   string         `json:"externalId,omitempty"`
	Email        string         `json:"email,omitempty"`
	PhoneE164    string         `json:"phoneE164,omitempty"`
	WhatsAppE164 string         `json:"whatsappE164,omitempty"`
	FirstName    string         `json:"firstName,omitempty"`
	LastName     string         `json:"lastName,omitempty"`
	Attributes   map[string]any `json:"attributes,omitempty"`
	Consent      *Consent       `json:"consent,omitempty"`
}

type ContactsResource struct{ c *Client }

// Upsert is project-scoped — caller picks the path because the dashboard +
// SDK both pass tenant + project explicitly.
func (r *ContactsResource) Upsert(ctx context.Context, tenantID, projectID string, in *UpsertContactInput) (*Contact, error) {
	out := &Contact{}
	if err := r.c.do(ctx, requestOpts{
		method: "POST",
		path:   "/v1/tenants/" + tenantID + "/projects/" + projectID + "/contacts",
		body:   in,
	}, out); err != nil {
		return nil, err
	}
	return out, nil
}

type ContactList struct {
	Items      []Contact `json:"items"`
	NextCursor string    `json:"nextCursor,omitempty"`
}

func (r *ContactsResource) List(ctx context.Context, tenantID, projectID string, search string, limit int) (*ContactList, error) {
	q := map[string]string{}
	if search != "" {
		q["q"] = search
	}
	if limit > 0 {
		q["limit"] = strconv.Itoa(limit)
	}
	out := &ContactList{}
	if err := r.c.do(ctx, requestOpts{
		method: "GET",
		path:   "/v1/tenants/" + tenantID + "/projects/" + projectID + "/contacts",
		query:  q,
	}, out); err != nil {
		return nil, err
	}
	return out, nil
}
