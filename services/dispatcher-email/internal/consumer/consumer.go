// Package consumer implements the RabbitMQ consumer + send loop.
//
// Per delivery:
//  1. Decode the DispatchJob.
//  2. Atomically transition the Message QUEUED→DISPATCHING (LoadMessage).
//     If null is returned the row was already handled — ack and move on.
//  3. List the project's enabled providers ordered by priority.
//  4. Try each provider in order until one accepts (transient errors only
//     fall through; permanent errors bubble out and stop the cascade).
//  5. On success: MarkSent + AppendEvent(PROVIDER_ACCEPTED) + Kafka emit.
//  6. On permanent failure: MarkFailed + AppendEvent(FAILED) + Kafka emit.
//  7. On transient exhaustion: leave row in DISPATCHING, nack-requeue.
//
// Delivery receipts (DELIVERED/READ/CLICKED/BOUNCED) are not handled here —
// they arrive via inbound-receiver → Kafka → a separate event consumer
// updates the Message + emits MessageEvent.
package consumer

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"time"

	"github.com/com0/com0/services/dispatcher-email/internal/adapter"
	"github.com/com0/com0/services/dispatcher-email/internal/config"
	"github.com/com0/com0/services/dispatcher-email/internal/events"
	"github.com/com0/com0/services/dispatcher-email/internal/model"
	"github.com/com0/com0/services/dispatcher-email/internal/render"
	"github.com/com0/com0/services/dispatcher-email/internal/store"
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

	// Each adapter registers under its Name(), which matches the enum value
	// stored in project_channel_providers.provider.
	reg := adapter.NewRegistry()
	regIf := func(ok bool, name string, build func() adapter.EmailAdapter) {
		if !ok {
			return
		}
		reg.Register(build())
		log.Info("registered email adapter", zap.String("provider", name))
	}

	regIf(cfg.SendGridAPIKey != "", "sendgrid",
		func() adapter.EmailAdapter { return adapter.NewSendGrid(cfg.SendGridAPIKey) })
	regIf(cfg.PostmarkServerToken != "", "postmark",
		func() adapter.EmailAdapter { return adapter.NewPostmark(cfg.PostmarkServerToken) })
	regIf(cfg.MailgunAPIKey != "" && cfg.MailgunDomain != "", "mailgun",
		func() adapter.EmailAdapter {
			return adapter.NewMailgun(cfg.MailgunAPIKey, cfg.MailgunDomain, cfg.MailgunRegion)
		})
	regIf(cfg.SMTPHost != "", "smtp",
		func() adapter.EmailAdapter {
			return adapter.NewSMTP(adapter.SMTPConfig{
				Host: cfg.SMTPHost, Port: cfg.SMTPPort,
				Username: cfg.SMTPUser, Password: cfg.SMTPPass,
				UseTLS: cfg.SMTPUseTLS,
			})
		})

	// SES needs a context and can fail on credential resolution, so it does not
	// fit the regIf shape.
	if cfg.AWSRegion != "" {
		ses, sesErr := adapter.NewSES(ctx, cfg.AWSRegion, cfg.SESConfigurationSet)
		if sesErr != nil {
			log.Warn("ses init", zap.Error(sesErr))
		} else {
			reg.Register(ses)
			log.Info("registered email adapter", zap.String("provider", "ses"))
		}
	}

	return &Consumer{cfg: cfg, log: log, conn: conn, ch: ch, registry: reg, store: st, events: pub}, nil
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
		_ = d.Nack(false, true) // transient
		return
	}
	if msg == nil {
		log.Debug("message no longer queued, skipping")
		_ = d.Ack(false)
		return
	}

	em, err := render.FromMessage(msg)
	if err != nil {
		log.Warn("render", zap.Error(err))
		_ = c.store.MarkFailed(ctx, msg.ID, "render_error", err.Error())
		c.events.Publish(ctx, events.MessageEvent{
			MessageID: msg.ID, TenantID: msg.TenantID, ProjectID: msg.ProjectID,
			Channel: msg.Channel, Kind: "FAILED", Status: "FAILED",
			OccurredAt: time.Now().UTC(),
			Details:    map[string]any{"reason": "render_error"},
		})
		_ = d.Ack(false)
		return
	}

	providers, err := c.store.ListProviders(ctx, msg.ProjectID, msg.Channel)
	if err != nil {
		log.Warn("list providers", zap.Error(err))
		_ = d.Nack(false, true)
		return
	}
	if len(providers) == 0 {
		_ = c.store.MarkFailed(ctx, msg.ID, "no_provider", "no enabled providers for channel")
		_ = d.Ack(false)
		return
	}

	var lastTransientErr error
	for _, p := range providers {
		if p.HealthState == "CIRCUIT_OPEN" {
			continue
		}
		ad, lookupErr := c.registry.Get(lower(p.Provider))
		if lookupErr != nil {
			log.Debug("provider not registered locally", zap.String("provider", p.Provider))
			continue
		}
		sendCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
		result, sendErr := ad.Send(sendCtx, em)
		cancel()
		if sendErr == nil {
			_ = c.store.MarkSent(ctx, msg.ID, ad.Name(), result.ProviderMessageID, 0)
			_ = c.store.AppendEvent(ctx, msg.ID, "PROVIDER_ACCEPTED", "dispatcher", map[string]any{
				"provider": ad.Name(), "providerMessageId": result.ProviderMessageID,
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
				zap.Duration("elapsed", time.Since(start)))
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
				Provider:   ad.Name(),
				OccurredAt: time.Now().UTC(),
				Details:    map[string]any{"error": sendErr.Error()},
			})
			_ = d.Ack(false)
			return
		}
		lastTransientErr = sendErr
		log.Debug("transient, trying next provider",
			zap.String("provider", ad.Name()), zap.Error(sendErr))
	}

	// All providers transiently failed — push back to the queue with a small
	// delay (rabbit redelivery) so we don't busy-spin on outage.
	log.Warn("all providers transient, requeueing", zap.Error(lastTransientErr))
	time.Sleep(time.Duration(min(msg.AttemptCount, 8)) * 500 * time.Millisecond)
	_ = d.Nack(false, true)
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
