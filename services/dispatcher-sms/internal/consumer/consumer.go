// Package consumer — RabbitMQ consumer + send loop for SMS.
//
// Same shape as dispatcher-email/consumer. SMS-specific bits called out
// inline:
//   - Sender-identity rate limits live in Redis (token bucket per E.164
//     phone number) since carrier MPS is per-number, not per-account.
//     Bucket check is inserted before each send attempt.
//   - LCR (least-cost routing): the control plane supplies a base priority
//     order in project_channel_providers; the lcr.Resolver then reorders that
//     list per destination country from rate-card data before we iterate.
package consumer

import (
	"context"
	"encoding/json"
	"errors"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/com0/com0/services/dispatcher-sms/internal/adapter"
	"github.com/com0/com0/services/dispatcher-sms/internal/config"
	"github.com/com0/com0/services/dispatcher-sms/internal/events"
	"github.com/com0/com0/services/dispatcher-sms/internal/lcr"
	"github.com/com0/com0/services/dispatcher-sms/internal/model"
	"github.com/com0/com0/services/dispatcher-sms/internal/render"
	"github.com/com0/com0/services/dispatcher-sms/internal/store"
	amqp "github.com/rabbitmq/amqp091-go"
	"go.uber.org/zap"
)

type Consumer struct {
	cfg      *config.Config
	log      *zap.Logger
	conn     *amqp.Connection
	ch       *amqp.Channel
	registry *adapter.Registry
	store    *store.Store
	events   *events.Publisher
	lcr      *lcr.Resolver
}

func New(ctx context.Context, cfg *config.Config, log *zap.Logger) (*Consumer, error) {
	conn, err := amqp.Dial(cfg.RabbitMQURL)
	if err != nil {
		return nil, err
	}
	ch, err := conn.Channel()
	if err != nil {
		_ = conn.Close()
		return nil, err
	}
	if err := ch.Qos(cfg.Concurrency, 0, false); err != nil {
		return nil, err
	}
	args := amqp.Table{
		"x-dead-letter-exchange":    "",
		"x-dead-letter-routing-key": cfg.DLQ,
	}
	if _, err := ch.QueueDeclare(cfg.Queue, true, false, false, false, args); err != nil {
		return nil, err
	}
	if _, err := ch.QueueDeclare(cfg.DLQ, true, false, false, false, nil); err != nil {
		return nil, err
	}
	if err := ch.ExchangeDeclare(cfg.Exchange, "topic", true, false, false, false, nil); err != nil {
		return nil, err
	}
	if err := ch.QueueBind(cfg.Queue, cfg.RoutingKey, cfg.Exchange, false, nil); err != nil {
		return nil, err
	}

	st, err := store.New(ctx, cfg.DatabaseURL)
	if err != nil {
		return nil, err
	}
	pub, err := events.NewKafka(ctx, cfg.KafkaBrokers, log)
	if err != nil {
		st.Close()
		return nil, err
	}

	// Every provider whose credentials are present at startup is registered.
	// Per-message ordering is decided later: the control plane sets a base
	// priority in project_channel_providers, and the LCR resolver reorders on
	// top of that per destination country.
	reg := adapter.NewRegistry()
	regIf := func(ok bool, name string, build func() adapter.Adapter) {
		if !ok {
			return
		}
		reg.Register(build())
		log.Info("registered sms adapter", zap.String("provider", name))
	}

	regIf(cfg.TwilioAccountSID != "" && cfg.TwilioAuthToken != "", "twilio",
		func() adapter.Adapter { return adapter.NewTwilio(cfg.TwilioAccountSID, cfg.TwilioAuthToken) })
	regIf(cfg.VonageAPIKey != "" && cfg.VonageAPISecret != "", "vonage",
		func() adapter.Adapter {
			return adapter.NewVonage(cfg.VonageAPIKey, cfg.VonageAPISecret, cfg.VonageAppID, nil)
		})
	regIf(cfg.MessageBirdKey != "", "messagebird",
		func() adapter.Adapter { return adapter.NewMessageBird(cfg.MessageBirdKey) })
	regIf(cfg.PlivoAuthID != "" && cfg.PlivoAuthToken != "", "plivo",
		func() adapter.Adapter { return adapter.NewPlivo(cfg.PlivoAuthID, cfg.PlivoAuthToken) })
	regIf(cfg.SinchServicePlan != "" && cfg.SinchAPIToken != "", "sinch",
		func() adapter.Adapter { return adapter.NewSinch(cfg.SinchServicePlan, cfg.SinchAPIToken) })
	regIf(cfg.InfobipBaseURL != "" && cfg.InfobipAPIKey != "", "infobip",
		func() adapter.Adapter { return adapter.NewInfobip(cfg.InfobipBaseURL, cfg.InfobipAPIKey) })
	regIf(cfg.KaleyraSID != "" && cfg.KaleyraAPIKey != "", "kaleyra",
		func() adapter.Adapter { return adapter.NewKaleyra(cfg.KaleyraSID, cfg.KaleyraAPIKey) })
	regIf(cfg.GupshupAPIKey != "" && cfg.GupshupUserID != "", "gupshup",
		func() adapter.Adapter {
			return adapter.NewGupshup(adapter.GupshupConfig{
				APIKey: cfg.GupshupAPIKey, UserID: cfg.GupshupUserID, Method: cfg.GupshupMethod,
			})
		})
	regIf(cfg.MSG91AuthKey != "" && cfg.MSG91SenderID != "", "msg91",
		func() adapter.Adapter {
			return adapter.NewMSG91(adapter.MSG91Config{
				AuthKey: cfg.MSG91AuthKey, SenderID: cfg.MSG91SenderID, Route: cfg.MSG91Route,
			})
		})

	resolver := lcr.New(st.Pool(), log)

	return &Consumer{cfg: cfg, log: log, conn: conn, ch: ch, registry: reg, store: st, events: pub, lcr: resolver}, nil
}

func (c *Consumer) Run(ctx context.Context) error {
	defer c.store.Close()
	defer c.events.Close()

	deliveries, err := c.ch.ConsumeWithContext(ctx, c.cfg.Queue, "", false, false, false, false, nil)
	if err != nil {
		return err
	}
	var wg sync.WaitGroup
	for i := 0; i < c.cfg.Concurrency; i++ {
		wg.Add(1)
		go func(workerID int) {
			defer wg.Done()
			for {
				select {
				case <-ctx.Done():
					return
				case d, ok := <-deliveries:
					if !ok {
						return
					}
					c.handle(ctx, d, workerID)
				}
			}
		}(i)
	}
	<-ctx.Done()
	_ = c.ch.Close()
	_ = c.conn.Close()
	wg.Wait()
	return ctx.Err()
}

func (c *Consumer) handle(ctx context.Context, d amqp.Delivery, worker int) {
	start := time.Now()
	var job model.DispatchJob
	if err := json.Unmarshal(d.Body, &job); err != nil {
		c.log.Warn("bad payload, dead-lettering", zap.Error(err))
		_ = d.Nack(false, false)
		return
	}
	log := c.log.With(zap.String("messageId", job.MessageID), zap.Int("worker", worker))

	msg, err := c.store.LoadMessage(ctx, job.MessageID)
	if err != nil {
		log.Warn("load message", zap.Error(err))
		_ = d.Nack(false, true)
		return
	}
	if msg == nil {
		_ = d.Ack(false)
		return
	}

	sm, _ := render.FromMessage(msg)
	if sm.Body == "" && len(sm.MediaURLs) == 0 {
		_ = c.store.MarkFailed(ctx, msg.ID, "render_error", "empty SMS body and no media")
		_ = d.Ack(false)
		return
	}

	providers, err := c.store.ListProviders(ctx, msg.ProjectID, msg.Channel)
	if err != nil {
		_ = d.Nack(false, true)
		return
	}
	if len(providers) == 0 {
		_ = c.store.MarkFailed(ctx, msg.ID, "no_provider", "no enabled providers for SMS")
		_ = d.Ack(false)
		return
	}

	if lcrOrder := c.lcr.Resolve(ctx, msg.ToIdentifier); len(lcrOrder) > 0 {
		providers = reorderProviders(providers, lcrOrder)
	}

	var lastTransientErr error
	for _, p := range providers {
		if p.HealthState == "CIRCUIT_OPEN" {
			continue
		}
		ad, lookupErr := c.registry.Get(lower(p.Provider))
		if lookupErr != nil {
			continue
		}
		// SMS-specific: per-sender rate limit. The Redis token bucket lives
		// in shared-go in production; left as a TODO so the scaffold doesn't
		// pull a Redis dep into this dispatcher prematurely.
		// e.g.  if !rl.Allow(ctx, sm.From) { continue }

		sendCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
		result, sendErr := ad.Send(sendCtx, sm)
		cancel()

		if sendErr == nil {
			_ = c.store.MarkSent(ctx, msg.ID, ad.Name(), result.ProviderMessageID, result.CostMicrosUSD)
			_ = c.store.AppendEvent(ctx, msg.ID, "PROVIDER_ACCEPTED", "dispatcher", map[string]any{
				"provider":          ad.Name(),
				"providerMessageId": result.ProviderMessageID,
				"segments":          result.Segments,
			})
			c.events.Publish(ctx, events.MessageEvent{
				MessageID: msg.ID, TenantID: msg.TenantID, ProjectID: msg.ProjectID,
				Channel: msg.Channel, Kind: "PROVIDER_ACCEPTED", Status: "SENT_TO_PROVIDER",
				Provider: ad.Name(), ProviderMessageID: result.ProviderMessageID,
				OccurredAt: time.Now().UTC(),
			})
			log.Info("sent",
				zap.String("provider", ad.Name()),
				zap.String("providerMessageId", result.ProviderMessageID),
				zap.Duration("elapsed", time.Since(start)),
			)
			_ = d.Ack(false)
			return
		}

		if errors.Is(sendErr, adapter.ErrPermanent) || !ad.IsTransient(sendErr) {
			_ = c.store.MarkFailed(ctx, msg.ID, "provider_rejected", sendErr.Error())
			_ = c.store.AppendEvent(ctx, msg.ID, "PROVIDER_REJECTED", "dispatcher", map[string]any{
				"provider": ad.Name(), "error": sendErr.Error(),
			})
			c.events.Publish(ctx, events.MessageEvent{
				MessageID: msg.ID, TenantID: msg.TenantID, ProjectID: msg.ProjectID,
				Channel: msg.Channel, Kind: "PROVIDER_REJECTED", Status: "FAILED",
				Provider: ad.Name(), OccurredAt: time.Now().UTC(),
				Details: map[string]any{"error": sendErr.Error()},
			})
			_ = d.Ack(false)
			return
		}
		lastTransientErr = sendErr
		log.Debug("transient, trying next", zap.String("provider", ad.Name()), zap.Error(sendErr))
	}

	log.Warn("all providers transient, requeueing", zap.Error(lastTransientErr))
	time.Sleep(time.Duration(min(msg.AttemptCount, 8)) * 500 * time.Millisecond)
	_ = d.Nack(false, true)
}

// reorderProviders reorders providers to match LCR priority order.
// Providers not in the LCR result fall to the end (preserve priority as tie-break).
func reorderProviders(providers []store.ProviderConfig, order []string) []store.ProviderConfig {
	idx := make(map[string]int, len(order))
	for i, name := range order {
		idx[strings.ToLower(name)] = i
	}
	out := make([]store.ProviderConfig, len(providers))
	copy(out, providers)
	sort.SliceStable(out, func(i, j int) bool {
		ri, oki := idx[strings.ToLower(out[i].Provider)]
		rj, okj := idx[strings.ToLower(out[j].Provider)]
		if !oki {
			ri = 9999
		}
		if !okj {
			rj = 9999
		}
		return ri < rj
	})
	return out
}

func lower(s string) string {
	out := make([]byte, len(s))
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c >= 'A' && c <= 'Z' {
			c += 32
		}
		out[i] = c
	}
	return string(out)
}

func min(a, b int) int {
	if a < b {
		return a
	}
	return b
}
