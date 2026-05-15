package com0

import (
	"context"
	"time"
)

type AgentsResource struct{ c *Client }

type AgentInvokeInput struct {
	AgentID        string         `json:"agentId"`
	Input          map[string]any `json:"input"`
	ConversationID string         `json:"conversationId,omitempty"`
	TriggerSource  string         `json:"triggerSource,omitempty"`
}

type AgentRunHandle struct {
	RunID     string    `json:"runId"`
	AgentID   string    `json:"agentId"`
	Status    string    `json:"status"`
	StartedAt time.Time `json:"startedAt"`
}

func (r *AgentsResource) Invoke(ctx context.Context, in *AgentInvokeInput) (*AgentRunHandle, error) {
	out := &AgentRunHandle{}
	if err := r.c.do(ctx, requestOpts{method: "POST", path: "/v1/agents/invoke", body: in}, out); err != nil {
		return nil, err
	}
	return out, nil
}

func (r *AgentsResource) GetRun(ctx context.Context, runID string) (map[string]any, error) {
	out := map[string]any{}
	if err := r.c.do(ctx, requestOpts{method: "GET", path: "/v1/agents/runs/" + runID}, &out); err != nil {
		return nil, err
	}
	return out, nil
}
