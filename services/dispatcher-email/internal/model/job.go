package model

import "time"

// DispatchJob is the payload published to com0.dispatch.email by the
// control-plane outbox publisher. Mirrors the message contract: minimal
// fields here; full payload is loaded from Postgres by message id.
type DispatchJob struct {
	MessageID    string     `json:"messageId"`
	TenantID     string     `json:"tenantId"`
	ProjectID    string     `json:"projectId"`
	Channel      string     `json:"channel"`
	ScheduledFor *time.Time `json:"scheduledFor,omitempty"`
	Attempt      int        `json:"attempt,omitempty"`
}
