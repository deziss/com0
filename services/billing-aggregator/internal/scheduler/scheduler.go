// Package scheduler runs the two periodic loops: aggregate usage + close
// out due subscription periods into invoices. Both loops swallow errors
// from a single iteration and log them — a bad row shouldn't stop the
// whole worker.
package scheduler

import (
	"context"
	"fmt"
	"time"

	"github.com/com0/com0/services/billing-aggregator/internal/store"
	stripeprov "github.com/com0/com0/services/billing-aggregator/internal/stripe"
	"go.uber.org/zap"
)

type Options struct {
	AggregateEvery time.Duration
	InvoiceEvery   time.Duration
	Logger         *zap.Logger
}

type Scheduler struct {
	store  *store.Store
	stripe *stripeprov.Client
	opts   *Options
}

func New(s *store.Store, st *stripeprov.Client, opts *Options) *Scheduler {
	return &Scheduler{store: s, stripe: st, opts: opts}
}

func (s *Scheduler) Run(ctx context.Context) error {
	aggT := time.NewTicker(s.opts.AggregateEvery)
	invT := time.NewTicker(s.opts.InvoiceEvery)
	defer aggT.Stop()
	defer invT.Stop()

	// Run once on start so we don't wait a full interval after a deploy.
	s.runAggregate(ctx)
	s.runInvoices(ctx)

	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-aggT.C:
			s.runAggregate(ctx)
		case <-invT.C:
			s.runInvoices(ctx)
		}
	}
}

func (s *Scheduler) runAggregate(ctx context.Context) {
	rollups, err := s.store.PendingRollups(ctx, 200)
	if err != nil {
		s.opts.Logger.Warn("pending rollups", zap.Error(err))
		return
	}
	for _, r := range rollups {
		actionID := fmt.Sprintf("%s:%s:%d", r.StripeSubscriptionID, r.Metric, r.WindowEnd.Unix())
		if err := s.stripe.PushUsage(ctx, r.StripeSubscriptionID, actionID, r.Quantity, r.WindowEnd.Unix()); err != nil {
			// Stripe failed — leave aggregated_at NULL so we retry next tick.
			s.opts.Logger.Warn("stripe push failed",
				zap.String("tenant", r.TenantID),
				zap.String("metric", r.Metric),
				zap.Error(err))
			continue
		}
		if err := s.store.MarkAggregated(ctx, r.RecordIDs); err != nil {
			s.opts.Logger.Warn("mark aggregated", zap.Error(err))
			continue
		}
		s.opts.Logger.Info("rolled up",
			zap.String("tenant", r.TenantID),
			zap.String("metric", r.Metric),
			zap.Int64("quantity", r.Quantity),
			zap.Int("rows", len(r.RecordIDs)))
	}
}

func (s *Scheduler) runInvoices(ctx context.Context) {
	due, err := s.store.DueSubscriptions(ctx, 100)
	if err != nil {
		s.opts.Logger.Warn("due subscriptions", zap.Error(err))
		return
	}
	for _, d := range due {
		lines, subtotal, err := s.store.LineItemsForPeriod(ctx, d.TenantID, d.PeriodStart, d.PeriodEnd)
		if err != nil {
			s.opts.Logger.Warn("line items", zap.Error(err))
			continue
		}
		// Tax computation is delegated to Stripe Tax (production). For the
		// scaffold we apply a flat 0% — line items already include taxes
		// where applicable based on the upstream provider's quote.
		tax := int64(0)
		total := subtotal + tax
		invID, err := s.store.CreateInvoice(ctx, d.ID, d.TenantID, d.Currency,
			d.PeriodStart, d.PeriodEnd, lines, subtotal, tax, total)
		if err != nil {
			s.opts.Logger.Warn("create invoice", zap.Error(err))
			continue
		}
		nextStart := d.PeriodEnd
		nextEnd := nextStart.AddDate(0, 1, 0)
		if err := s.store.AdvancePeriod(ctx, d.ID, nextStart, nextEnd); err != nil {
			s.opts.Logger.Warn("advance period", zap.Error(err))
			continue
		}
		s.opts.Logger.Info("invoice issued",
			zap.String("tenant", d.TenantID),
			zap.String("invoice", invID),
			zap.Int64("totalMicros", total))
	}
}
