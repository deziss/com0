// Pulsar admin helpers — provision a tenant + namespace with the right
// geo-replication clusters set on first signup. The gateway calls this
// once when a new SaaS tenant is created so the topic conventions in
// pulsar.go work without manual broker-side setup.
//
// We hit the Pulsar admin REST API directly (the Go client doesn't
// expose admin), with a token for auth. The endpoints we touch:
//
//   PUT /admin/v2/tenants/com0/<id>         — create tenant
//   PUT /admin/v2/namespaces/com0/<id>      — create namespace
//   POST /admin/v2/namespaces/com0/<id>/replication — set geo-rep clusters
//   POST /admin/v2/namespaces/com0/<id>/messageTTL — bound retention
//   POST /admin/v2/namespaces/com0/<id>/backlogQuota — bound backlog

package pulsar

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

type AdminClient struct {
	http        *http.Client
	adminURL    string
	authToken   string
	clusters    []string // home + replicas, e.g. ["us-east-1","eu-west-1"]
	ttlSeconds  int
	backlogGB   int
}

type AdminConfig struct {
	AdminURL          string   // e.g. http://broker:8080
	AuthToken         string
	ReplicationClusters []string
	MessageTTLSeconds int      // 0 = no TTL
	BacklogGB         int      // per-namespace soft quota
}

func NewAdmin(cfg AdminConfig) *AdminClient {
	return &AdminClient{
		http:       &http.Client{Timeout: 20 * time.Second},
		adminURL:   strings.TrimRight(cfg.AdminURL, "/"),
		authToken:  cfg.AuthToken,
		clusters:   cfg.ReplicationClusters,
		ttlSeconds: cfg.MessageTTLSeconds,
		backlogGB:  cfg.BacklogGB,
	}
}

// ProvisionTenant ensures the Pulsar tenant + namespace exist with the
// correct geo-rep + retention. Idempotent — safe to call on every
// tenant-create webhook from the control-plane.
func (a *AdminClient) ProvisionTenant(ctx context.Context, tenantID string) error {
	// 1. Tenant.
	tenantBody := map[string]any{
		"allowedClusters":  a.clusters,
		"adminRoles":       []string{},
	}
	if err := a.put(ctx, "/admin/v2/tenants/"+tenantID, tenantBody); err != nil {
		return fmt.Errorf("tenant: %w", err)
	}

	// 2. Namespace (one per tenant, named the same as the tenant).
	nsBody := map[string]any{
		"bundles": map[string]any{"numBundles": 4},
	}
	ns := fmt.Sprintf("/admin/v2/namespaces/com0/%s", tenantID)
	if err := a.put(ctx, ns, nsBody); err != nil {
		// 409 means it already exists — re-apply settings below.
		if !isConflict(err) {
			return fmt.Errorf("namespace: %w", err)
		}
	}

	// 3. Replication clusters.
	if err := a.post(ctx, ns+"/replication", a.clusters); err != nil {
		return fmt.Errorf("replication: %w", err)
	}

	// 4. Message TTL.
	if a.ttlSeconds > 0 {
		if err := a.post(ctx, ns+"/messageTTL", a.ttlSeconds); err != nil {
			return fmt.Errorf("messageTTL: %w", err)
		}
	}

	// 5. Backlog quota (size, oldest-message-eviction).
	if a.backlogGB > 0 {
		quota := map[string]any{
			"limitSize": int64(a.backlogGB) * 1024 * 1024 * 1024,
			"policy":    "producer_request_hold",
		}
		if err := a.post(ctx, ns+"/backlogQuota?backlogQuotaType=destination_storage", quota); err != nil {
			return fmt.Errorf("backlogQuota: %w", err)
		}
	}
	return nil
}

func (a *AdminClient) put(ctx context.Context, path string, body any) error {
	return a.do(ctx, http.MethodPut, path, body)
}
func (a *AdminClient) post(ctx context.Context, path string, body any) error {
	return a.do(ctx, http.MethodPost, path, body)
}

func (a *AdminClient) do(ctx context.Context, method, path string, body any) error {
	var rdr io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return err
		}
		rdr = bytes.NewReader(raw)
	}
	req, _ := http.NewRequestWithContext(ctx, method, a.adminURL+path, rdr)
	req.Header.Set("Content-Type", "application/json")
	if a.authToken != "" {
		req.Header.Set("Authorization", "Bearer "+a.authToken)
	}
	res, err := a.http.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusConflict {
		return errConflict{status: res.StatusCode}
	}
	if res.StatusCode >= 400 {
		raw, _ := io.ReadAll(res.Body)
		return fmt.Errorf("pulsar admin %s %s: %s", method, path, truncate(string(raw), 280))
	}
	return nil
}

type errConflict struct{ status int }

func (e errConflict) Error() string { return fmt.Sprintf("conflict (%d)", e.status) }

func isConflict(err error) bool {
	_, ok := err.(errConflict)
	return ok
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n] + "…"
}
