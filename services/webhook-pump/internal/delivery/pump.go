// Package delivery is the worker pool that posts events to customer endpoints.
//
// One Pump runs Concurrency goroutines. Each goroutine pulls a slice of
// claimed rows from the store, signs the body, POSTs it, and writes the
// outcome back. Backoff between attempts uses exponential growth + jitter
// capped at 1 hour; the retry-after header from the customer is honored.
package delivery

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"math"
	"math/rand"
	"net/http"
	"strconv"
	"sync"
	"time"

	"github.com/com0/com0/services/webhook-pump/internal/sign"
	"github.com/com0/com0/services/webhook-pump/internal/store"
	"go.uber.org/zap"
)

type Options struct {
	Concurrency    int
	ClaimBatchSize int
	PollInterval   time.Duration
	HTTPTimeout    time.Duration
	MaxAttempts    int
	Logger         *zap.Logger
}

type Pump struct {
	store *store.Store
	opts  *Options
	http  *http.Client
}

func NewPump(s *store.Store, opts *Options) *Pump {
	return &Pump{
		store: s,
		opts:  opts,
		http: &http.Client{
			Timeout: opts.HTTPTimeout,
			// Default transport is fine — we want connection reuse across
			// many customers but no follow-redirects (a webhook URL must be
			// stable; redirects often hide misconfiguration).
			CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse },
		},
	}
}

func (p *Pump) Run(ctx context.Context) error {
	jobs := make(chan store.Delivery, p.opts.Concurrency*2)
	var wg sync.WaitGroup
	for i := 0; i < p.opts.Concurrency; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for d := range jobs {
				p.deliver(ctx, d)
			}
		}()
	}

	tick := time.NewTicker(p.opts.PollInterval)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			close(jobs)
			wg.Wait()
			return ctx.Err()
		case <-tick.C:
			batch, err := p.store.Claim(ctx, p.opts.ClaimBatchSize)
			if err != nil {
				p.opts.Logger.Warn("claim", zap.Error(err))
				continue
			}
			for _, d := range batch {
				select {
				case jobs <- d:
				case <-ctx.Done():
					close(jobs)
					wg.Wait()
					return ctx.Err()
				}
			}
		}
	}
}

func (p *Pump) deliver(ctx context.Context, d store.Delivery) {
	log := p.opts.Logger.With(zap.String("deliveryId", d.ID), zap.String("topic", d.Topic))
	body, err := buildBody(d)
	if err != nil {
		log.Warn("body", zap.Error(err))
		_ = p.store.MarkFailure(ctx, d.ID, 0, 0, err.Error(), p.opts.MaxAttempts, time.Minute)
		return
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, d.URL, bytes.NewReader(body))
	if err != nil {
		_ = p.store.MarkFailure(ctx, d.ID, 0, 0, err.Error(), p.opts.MaxAttempts, time.Minute)
		return
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Com0-Signature", sign.Sign(d.SigningSecret, body, time.Now().UTC()))
	req.Header.Set("X-Com0-Topic", d.Topic)
	req.Header.Set("X-Com0-Delivery-Id", d.ID)
	req.Header.Set("X-Com0-Webhook-Id", d.WebhookID)
	req.Header.Set("User-Agent", "Com0-Webhooks/1")
	applyExtraHeaders(req, d.HeadersJSON)

	start := time.Now()
	resp, err := p.http.Do(req)
	elapsed := int(time.Since(start).Milliseconds())

	if err != nil {
		delay := backoff(d.Attempts)
		log.Debug("transport error", zap.Error(err), zap.Duration("nextAttempt", delay))
		_ = p.store.MarkFailure(ctx, d.ID, 0, elapsed, err.Error(), p.opts.MaxAttempts, delay)
		return
	}
	defer resp.Body.Close()

	bodyBytes, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		_ = p.store.MarkSuccess(ctx, d.ID, resp.StatusCode, elapsed)
		log.Debug("ok", zap.Int("status", resp.StatusCode), zap.Int("ms", elapsed))
		return
	}

	delay := backoff(d.Attempts)
	if h := resp.Header.Get("Retry-After"); h != "" {
		if secs, err := strconv.Atoi(h); err == nil && secs > 0 {
			delay = time.Duration(secs) * time.Second
		}
	}
	log.Debug("non-2xx", zap.Int("status", resp.StatusCode), zap.Duration("nextAttempt", delay))
	_ = p.store.MarkFailure(ctx, d.ID, resp.StatusCode, elapsed, string(bodyBytes), p.opts.MaxAttempts, delay)
}

// backoff: exponential with full jitter, capped at 1 hour.
func backoff(attempts int) time.Duration {
	exp := time.Duration(math.Min(float64(time.Hour), float64(time.Second)*math.Pow(2, float64(attempts))))
	jitter := time.Duration(rand.Int63n(int64(exp)))
	return jitter
}

type bodyEnvelope struct {
	ID         string          `json:"id"`
	Topic      string          `json:"topic"`
	OccurredAt time.Time       `json:"occurredAt"`
	Data       json.RawMessage `json:"data"`
}

func buildBody(d store.Delivery) ([]byte, error) {
	env := bodyEnvelope{
		ID:         d.ID,
		Topic:      d.Topic,
		OccurredAt: time.Now().UTC(),
		Data:       d.PayloadJSON,
	}
	return json.Marshal(env)
}

func applyExtraHeaders(req *http.Request, raw json.RawMessage) {
	if len(raw) == 0 {
		return
	}
	hdrs := map[string]string{}
	if err := json.Unmarshal(raw, &hdrs); err != nil {
		return
	}
	for k, v := range hdrs {
		req.Header.Set(k, v)
	}
}
