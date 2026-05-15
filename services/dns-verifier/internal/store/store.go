// Package store wraps the slice of Postgres the verifier touches.
package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

type Store struct{ pool *pgxpool.Pool }

func New(ctx context.Context, dsn string) (*Store, error) {
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		return nil, err
	}
	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		return nil, fmt.Errorf("pg ping: %w", err)
	}
	return &Store{pool: pool}, nil
}

func (s *Store) Close() { s.pool.Close() }

// Pending is the row the scanner needs to verify. We carry the lifecycle
// JSON inline so the worker can read selectors + tokens without a follow-up.
type Pending struct {
	ID            string
	TenantID      string
	ProjectID     string
	Channel       string
	Kind          string
	Status        string
	Identifier    string
	Lifecycle     map[string]any
	LastCheckedAt time.Time
}

// ListPending returns sender identities still in PENDING/VERIFYING. We
// rate-limit per-row by `lifecycle_json.lastCheckedAt`: rows checked in
// the past minute are skipped so a tight scan loop doesn't hammer DNS.
func (s *Store) ListPending(ctx context.Context, kinds []string, limit int) ([]Pending, error) {
	const q = `
		SELECT id, tenant_id, project_id, channel::text, kind::text, status::text, identifier,
		       coalesce(lifecycle_json, '{}'::jsonb)
		FROM   sender_identities
		WHERE  status IN ('PENDING','VERIFYING')
		  AND  kind = ANY($1::"SenderKind"[])
		ORDER  BY updated_at ASC
		LIMIT  $2
	`
	rows, err := s.pool.Query(ctx, q, kinds, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Pending
	for rows.Next() {
		var p Pending
		var raw json.RawMessage
		if err := rows.Scan(&p.ID, &p.TenantID, &p.ProjectID, &p.Channel, &p.Kind, &p.Status, &p.Identifier, &raw); err != nil {
			return nil, err
		}
		_ = json.Unmarshal(raw, &p.Lifecycle)
		if p.Lifecycle == nil {
			p.Lifecycle = map[string]any{}
		}
		if v, ok := p.Lifecycle["lastCheckedAt"].(string); ok {
			t, err := time.Parse(time.RFC3339, v)
			if err == nil {
				p.LastCheckedAt = t
			}
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

// MarkVerified flips the row to VERIFIED + records what we observed.
func (s *Store) MarkVerified(ctx context.Context, id string, observed map[string]any) error {
	patch, err := json.Marshal(map[string]any{
		"verifiedAt":    time.Now().UTC().Format(time.RFC3339),
		"lastCheckedAt": time.Now().UTC().Format(time.RFC3339),
		"checks":        observed,
	})
	if err != nil {
		return err
	}
	_, err = s.pool.Exec(ctx,
		`UPDATE sender_identities
		 SET    status = 'VERIFIED',
		        lifecycle_json = COALESCE(lifecycle_json, '{}'::jsonb) || $2::jsonb,
		        updated_at = NOW()
		 WHERE  id = $1`,
		id, patch,
	)
	return err
}

// MarkChecked just stamps the last-check timestamp + any observed misses.
// Status stays at VERIFYING (or moves there from PENDING) so the dashboard
// can render an "in progress" pill instead of a stale PENDING.
func (s *Store) MarkChecked(ctx context.Context, id string, observed map[string]any) error {
	patch, err := json.Marshal(map[string]any{
		"lastCheckedAt": time.Now().UTC().Format(time.RFC3339),
		"checks":        observed,
	})
	if err != nil {
		return err
	}
	_, err = s.pool.Exec(ctx,
		`UPDATE sender_identities
		 SET    status = CASE WHEN status = 'PENDING' THEN 'VERIFYING'::"SenderStatus" ELSE status END,
		        lifecycle_json = COALESCE(lifecycle_json, '{}'::jsonb) || $2::jsonb,
		        updated_at = NOW()
		 WHERE  id = $1`,
		id, patch,
	)
	return err
}

// LifecycleSelector pulls just the dkimSelector field — used by tests.
func (p *Pending) LifecycleString(key string) string {
	if v, ok := p.Lifecycle[key].(string); ok {
		return v
	}
	return ""
}

// Sentinel returned by callers that want to distinguish "no rows" from a
// real error.
var ErrNoRows = errors.New("no rows")
