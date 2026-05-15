package model

import "time"

type DispatchJob struct {
	MessageID    string     `json:"messageId"`
	TenantID     string     `json:"tenantId"`
	ProjectID    string     `json:"projectId"`
	Channel      string     `json:"channel"`
	ScheduledFor *time.Time `json:"scheduledFor,omitempty"`
	Attempt      int        `json:"attempt,omitempty"`
}
