// Background poller — every PollInterval, refresh TCR + carrier state
// for everything PENDING. Sets up no Redis locks because there's only
// one number-manager replica per cluster in practice; if we scale to
// multi-replica we add a Redis-Redlock around the tick.

package poller

import (
	"context"
	"time"

	"go.uber.org/zap"

	"github.com/com0/com0/services/number-manager/internal/lifecycle"
)

type Poller struct {
	mgr      *lifecycle.Manager
	log      *zap.Logger
	interval time.Duration
}

func New(mgr *lifecycle.Manager, log *zap.Logger, interval time.Duration) *Poller {
	if interval <= 0 {
		interval = 5 * time.Minute
	}
	return &Poller{mgr: mgr, log: log, interval: interval}
}

func (p *Poller) Run(ctx context.Context) {
	t := time.NewTicker(p.interval)
	defer t.Stop()
	p.tick(ctx) // immediate sweep on startup
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			p.tick(ctx)
		}
	}
}

func (p *Poller) tick(ctx context.Context) {
	tCtx, cancel := context.WithTimeout(ctx, p.interval-5*time.Second)
	defer cancel()
	if n, err := p.mgr.PollTCR(tCtx); err != nil {
		p.log.Warn("tcr poll failed", zap.Error(err))
	} else if n > 0 {
		p.log.Info("tcr poll updates", zap.Int("count", n))
	}
	if n, err := p.mgr.PollPorts(tCtx); err != nil {
		p.log.Warn("port poll failed", zap.Error(err))
	} else if n > 0 {
		p.log.Info("port poll updates", zap.Int("count", n))
	}
}
