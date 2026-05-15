// Package worker contains the data-driven Temporal workflow.
//
// The workflow function is generic — it loads the DSL graph from Postgres
// once at start (via a side-effect activity, since direct DB calls are
// non-deterministic in workflow context) and walks the nodes. Each I/O
// node calls a typed activity; conditional nodes evaluate against the
// running variable state.
//
// We deliberately keep the DSL execution simple at this layer:
//
//   nodes: { id, kind, args, next }
//   kinds: send_message | http_call | lookup_contact | wait | branch | end
//
// More expressive shapes (sub-workflows, parallel forks) layer on top of
// the same activity set without changing the workflow function.
package worker

import (
	"errors"
	"fmt"
	"time"

	"github.com/com0/com0/services/workflow-runtime/internal/activities"
	"go.temporal.io/sdk/temporal"
	"go.temporal.io/sdk/workflow"
)

// RunInput is what the control plane (or a Temporal client) passes when
// starting a workflow execution. The DSL itself is embedded so the
// workflow function never reads from the DB outside activities.
type RunInput struct {
	RunID     string         `json:"runId"`
	TenantID  string         `json:"tenantId"`
	ProjectID string         `json:"projectId"`
	APIBase   string         `json:"apiBase"`
	APIKey    string         `json:"apiKey"`
	DSL       map[string]any `json:"dsl"`
	Trigger   map[string]any `json:"trigger"`
}

// RunWorkflow is the registered Temporal workflow.
func RunWorkflow(ctx workflow.Context, in RunInput) error {
	logger := workflow.GetLogger(ctx)

	options := workflow.ActivityOptions{
		StartToCloseTimeout: 60 * time.Second,
		RetryPolicy: &temporal.RetryPolicy{
			InitialInterval:    time.Second,
			BackoffCoefficient: 2.0,
			MaximumInterval:    30 * time.Second,
			MaximumAttempts:    5,
		},
	}
	ctx = workflow.WithActivityOptions(ctx, options)

	state := map[string]any{
		"input":   in.Trigger,
		"output":  map[string]any{},
		"current": startNode(in.DSL),
	}

	for i := 0; i < 256; i++ { // hard ceiling against accidental infinite loops
		nodeID, _ := state["current"].(string)
		if nodeID == "" {
			break
		}
		node := nodeByID(in.DSL, nodeID)
		if node == nil {
			return finish(ctx, in.RunID, "FAILED", state, fmt.Errorf("unknown node %q", nodeID))
		}
		kind, _ := node["kind"].(string)
		args := mapOf(node["args"])
		logger.Info("workflow node", "id", nodeID, "kind", kind)

		switch kind {
		case "send_message":
			var out activities.SendMessageOutput
			err := workflow.ExecuteActivity(ctx, "SendMessage", activities.SendMessageInput{
				APIBase:    in.APIBase,
				APIKey:     in.APIKey,
				TenantID:   in.TenantID,
				Channel:    stringOf(args["channel"]),
				To:         stringOf(args["to"]),
				Body:       mapOf(args["body"]),
				TemplateID: stringOf(args["templateId"]),
				ContactID:  stringOf(args["contactId"]),
				IdempKey:   fmt.Sprintf("wf-%s-%s", in.RunID, nodeID),
			}).Get(ctx, &out)
			if err != nil {
				return finish(ctx, in.RunID, "FAILED", state, err)
			}
			(state["output"]).(map[string]any)[nodeID] = out
		case "http_call":
			var out activities.HTTPCallOutput
			err := workflow.ExecuteActivity(ctx, "HTTPCall", activities.HTTPCallInput{
				URL:     stringOf(args["url"]),
				Method:  stringOf(args["method"]),
				Headers: stringMap(args["headers"]),
				Body:    args["body"],
			}).Get(ctx, &out)
			if err != nil {
				return finish(ctx, in.RunID, "FAILED", state, err)
			}
			(state["output"]).(map[string]any)[nodeID] = out
		case "lookup_contact":
			var out map[string]any
			err := workflow.ExecuteActivity(ctx, "LookupContact", activities.LookupContactInput{
				ProjectID: in.ProjectID,
				Email:     stringOf(args["email"]),
			}).Get(ctx, &out)
			if err != nil {
				return finish(ctx, in.RunID, "FAILED", state, err)
			}
			(state["output"]).(map[string]any)[nodeID] = out
		case "wait":
			d := durationOf(args["seconds"])
			_ = workflow.Sleep(ctx, d)
		case "branch":
			// `args.condition` is a free-form key the DSL author writes;
			// the runtime evaluates against the accumulated `state.output`.
			// For the scaffold we use a tiny rule: when condition value is
			// truthy, take `nextTrue`, otherwise `nextFalse`.
			val := dig(state, stringOf(args["condition"]))
			next := stringOf(args["nextFalse"])
			if isTruthy(val) {
				next = stringOf(args["nextTrue"])
			}
			state["current"] = next
			continue
		case "end":
			return finish(ctx, in.RunID, "COMPLETED", state, nil)
		default:
			return finish(ctx, in.RunID, "FAILED", state, fmt.Errorf("unknown node kind %q", kind))
		}

		state["current"] = stringOf(node["next"])
	}
	return finish(ctx, in.RunID, "FAILED", state, errors.New("iteration cap reached"))
}

func finish(ctx workflow.Context, runID, status string, state map[string]any, err error) error {
	errMsg := ""
	if err != nil {
		errMsg = err.Error()
	}
	_ = workflow.ExecuteActivity(ctx, "UpdateRunStatus", activities.UpdateRunStatusInput{
		RunID:  runID,
		Status: status,
		Output: mapOf(state["output"]),
		Error:  errMsg,
	}).Get(ctx, nil)
	return err
}

// ---------------------------------------------------------------- helpers

func nodeByID(dsl map[string]any, id string) map[string]any {
	nodes, _ := dsl["nodes"].([]any)
	for _, n := range nodes {
		nm, _ := n.(map[string]any)
		if stringOf(nm["id"]) == id {
			return nm
		}
	}
	return nil
}

func startNode(dsl map[string]any) string {
	if s := stringOf(dsl["start"]); s != "" {
		return s
	}
	nodes, _ := dsl["nodes"].([]any)
	if len(nodes) > 0 {
		return stringOf(mapOf(nodes[0])["id"])
	}
	return ""
}

func stringOf(v any) string {
	if v == nil {
		return ""
	}
	if s, ok := v.(string); ok {
		return s
	}
	return fmt.Sprintf("%v", v)
}

func mapOf(v any) map[string]any {
	if m, ok := v.(map[string]any); ok {
		return m
	}
	return map[string]any{}
}

func stringMap(v any) map[string]string {
	out := map[string]string{}
	for k, val := range mapOf(v) {
		out[k] = stringOf(val)
	}
	return out
}

func durationOf(v any) time.Duration {
	switch t := v.(type) {
	case float64:
		return time.Duration(t) * time.Second
	case int:
		return time.Duration(t) * time.Second
	}
	return 0
}

func isTruthy(v any) bool {
	switch t := v.(type) {
	case bool:
		return t
	case string:
		return t != "" && t != "false" && t != "0"
	case float64:
		return t != 0
	case int:
		return t != 0
	case nil:
		return false
	}
	return v != nil
}

func dig(state map[string]any, path string) any {
	if path == "" {
		return nil
	}
	cur := any(state)
	for _, seg := range splitDot(path) {
		m, ok := cur.(map[string]any)
		if !ok {
			return nil
		}
		cur = m[seg]
	}
	return cur
}

func splitDot(s string) []string {
	out := []string{}
	cur := ""
	for _, c := range s {
		if c == '.' {
			if cur != "" {
				out = append(out, cur)
			}
			cur = ""
			continue
		}
		cur += string(c)
	}
	if cur != "" {
		out = append(out, cur)
	}
	return out
}
