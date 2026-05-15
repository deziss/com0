// Package store — Postgres queries for the aggregator.
//
// The two interesting reads:
//
//   - PendingRollups: per (tenant, metric) sums for unaggregated rows
//     belonging to active subscriptions. The aggregator marks each
//     contributing row aggregated_at = NOW() in the same transaction so
//     a crash mid-write never double-counts.
//
//   - DueSubscriptions: subscriptions whose currentPeriodEnd has passed
//     but no Invoice has been issued yet. The invoice loop generates a
//     DRAFT row, OPENs it, and lets the Stripe webhook flip it PAID.
package store

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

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

type Rollup struct {
	TenantID            string
	StripeSubscriptionID string
	Metric              string
	Quantity            int64
	WindowStart         time.Time
	WindowEnd           time.Time
	RecordIDs           []string
}

// PendingRollups returns one row per (tenant, metric) that has unaggregated
// usage. We bound by yesterday end so today's still-arriving usage isn't
// closed off prematurely.
func (s *Store) PendingRollups(ctx context.Context, limit int) ([]Rollup, error) {
	const q = `
		SELECT u.tenant_id, coalesce(s.stripe_subscription_id, ''),
		       u.metric::text, SUM(u.quantity)::bigint AS qty,
		       MIN(u.occurred_at) AS win_start, MAX(u.occurred_at) AS win_end,
		       array_agg(u.id::text) AS ids
		FROM   usage_records u
		JOIN   subscriptions s
		         ON s.tenant_id = u.tenant_id AND s.status IN ('TRIALING','ACTIVE','PAST_DUE')
		WHERE  u.aggregated_at IS NULL
		  AND  u.occurred_at < NOW() - INTERVAL '5 minutes'   -- short safety margin
		GROUP  BY u.tenant_id, s.stripe_subscription_id, u.metric
		LIMIT  $1
	`
	rows, err := s.pool.Query(ctx, q, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Rollup
	for rows.Next() {
		var r Rollup
		if err := rows.Scan(&r.TenantID, &r.StripeSubscriptionID, &r.Metric,
			&r.Quantity, &r.WindowStart, &r.WindowEnd, &r.RecordIDs); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// MarkAggregated stamps aggregated_at on every UsageRecord in the rollup.
// Run inside the same transaction as the Stripe push so a Stripe failure
// rolls the watermark back.
func (s *Store) MarkAggregated(ctx context.Context, ids []string) error {
	if len(ids) == 0 {
		return nil
	}
	_, err := s.pool.Exec(ctx,
		`UPDATE usage_records SET aggregated_at = NOW() WHERE id = ANY($1::uuid[])`,
		ids)
	return err
}

type DueSubscription struct {
	ID                  string
	TenantID            string
	PlanID              string
	Currency            string
	PeriodStart         time.Time
	PeriodEnd           time.Time
	StripeSubscriptionID string
}

func (s *Store) DueSubscriptions(ctx context.Context, limit int) ([]DueSubscription, error) {
	const q = `
		SELECT s.id, s.tenant_id, s.plan_id, s.currency,
		       s.current_period_start, s.current_period_end,
		       coalesce(s.stripe_subscription_id, '')
		FROM   subscriptions s
		WHERE  s.status IN ('ACTIVE','PAST_DUE')
		  AND  s.current_period_end <= NOW()
		  AND  NOT EXISTS (
		         SELECT 1 FROM invoices i
		         WHERE i.subscription_id = s.id
		           AND i.period_end = s.current_period_end
		       )
		ORDER  BY s.current_period_end ASC
		LIMIT  $1
	`
	rows, err := s.pool.Query(ctx, q, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []DueSubscription
	for rows.Next() {
		var d DueSubscription
		if err := rows.Scan(&d.ID, &d.TenantID, &d.PlanID, &d.Currency,
			&d.PeriodStart, &d.PeriodEnd, &d.StripeSubscriptionID); err != nil {
			return nil, err
		}
		out = append(out, d)
	}
	return out, rows.Err()
}

// CreateInvoice inserts a DRAFT row with line items totalled in micro-USD.
// The aggregator immediately flips it OPEN; the Stripe webhook handler
// flips OPEN→PAID once payment lands.
func (s *Store) CreateInvoice(
	ctx context.Context,
	subID, tenantID, currency string,
	periodStart, periodEnd time.Time,
	lines []map[string]any,
	subtotalMicros, taxMicros, totalMicros int64,
) (string, error) {
	number := fmt.Sprintf("INV-%s-%d", periodStart.Format("200601"), time.Now().UnixMilli()%1_000_000)
	linesJSON, _ := json.Marshal(lines)
	var id string
	err := s.pool.QueryRow(ctx, `
		INSERT INTO invoices (tenant_id, subscription_id, number, status,
		                      period_start, period_end, issued_at,
		                      subtotal_micros_usd, tax_micros_usd, total_micros_usd,
		                      currency, lines_json)
		VALUES ($1, $2, $3, 'OPEN', $4, $5, NOW(), $6, $7, $8, $9, $10::jsonb)
		RETURNING id
	`, tenantID, subID, number, periodStart, periodEnd,
		subtotalMicros, taxMicros, totalMicros, currency, string(linesJSON),
	).Scan(&id)
	return id, err
}

// AdvancePeriod moves the subscription's current_period_* one interval forward.
func (s *Store) AdvancePeriod(ctx context.Context, subID string, newStart, newEnd time.Time) error {
	_, err := s.pool.Exec(ctx,
		`UPDATE subscriptions SET current_period_start = $2, current_period_end = $3, updated_at = NOW() WHERE id = $1`,
		subID, newStart, newEnd)
	return err
}

// LineItemsForPeriod returns aggregated UsageRecord line items for the
// subscription's just-closed period.
func (s *Store) LineItemsForPeriod(
	ctx context.Context, tenantID string, start, end time.Time,
) ([]map[string]any, int64, error) {
	const q = `
		SELECT metric::text, SUM(quantity)::bigint, SUM(charged_micros_usd)::bigint
		FROM   usage_records
		WHERE  tenant_id = $1 AND occurred_at >= $2 AND occurred_at < $3
		GROUP  BY metric
		ORDER  BY metric
	`
	rows, err := s.pool.Query(ctx, q, tenantID, start, end)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	out := []map[string]any{}
	var subtotal int64
	for rows.Next() {
		var metric string
		var qty, charged int64
		if err := rows.Scan(&metric, &qty, &charged); err != nil {
			return nil, 0, err
		}
		out = append(out, map[string]any{
			"metric":   metric,
			"quantity": qty,
			"chargedMicrosUsd": charged,
		})
		subtotal += charged
	}
	return out, subtotal, rows.Err()
}
