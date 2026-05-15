// Package store — Postgres helpers for the workflow runtime.
//
// We deliberately don't carry the workflow state in Postgres — Temporal
// handles that. We only persist (a) the run lifecycle row that the
// dashboard surfaces, and (b) auxiliary reads like contact lookup that
// activities need on the way through.
package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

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

// LoadDSL fetches the JSON DSL for a workflow run's active version. Each
// run pins a version at trigger-time, so edits to the workflow mid-run
// don't observably change behaviour.
func (s *Store) LoadDSL(ctx context.Context, runID string) (map[string]any, error) {
	const q = `
		SELECT v.dsl_json
		FROM   workflow_runs r
		JOIN   workflow_versions v ON v.id = r.workflow_version_id
		WHERE  r.id = $1
	`
	var raw json.RawMessage
	if err := s.pool.QueryRow(ctx, q, runID).Scan(&raw); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, nil
		}
		return nil, err
	}
	out := map[string]any{}
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// FinishRun marks a WorkflowRun terminal with the final status + output.
func (s *Store) FinishRun(ctx context.Context, runID, status string, output map[string]any, errMsg string) error {
	buf, _ := json.Marshal(output)
	const q = `
		UPDATE workflow_runs
		SET    status = $2::"WorkflowRunStatus",
		       output_json = $3::jsonb,
		       error_message = $4,
		       finished_at = NOW()
		WHERE  id = $1
	`
	_, err := s.pool.Exec(ctx, q, runID, status, string(buf), errMsg)
	return err
}

// LookupContactByEmail is the read backing the lookup_contact activity.
func (s *Store) LookupContactByEmail(ctx context.Context, projectID, email string) (map[string]any, error) {
	const q = `
		SELECT id, coalesce(first_name, '') AS first_name,
		       coalesce(last_name, '')  AS last_name,
		       coalesce(phone_e164, '') AS phone
		FROM   contacts
		WHERE  project_id = $1 AND email = $2 AND deleted_at IS NULL
		LIMIT  1
	`
	var (
		id, fn, ln, phone string
	)
	err := s.pool.QueryRow(ctx, q, projectID, email).Scan(&id, &fn, &ln, &phone)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return map[string]any{"id": id, "firstName": fn, "lastName": ln, "phoneE164": phone}, nil
}

// Pool exposes the underlying pool for activities that need ad-hoc reads.
func (s *Store) Pool() *pgxpool.Pool { return s.pool }
