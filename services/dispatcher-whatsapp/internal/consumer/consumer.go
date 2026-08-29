// Package consumer — RabbitMQ consumer + send loop for WhatsApp.
//
// Channel-specific bits called out inline:
//
//   - 24h freeform-window check. WhatsApp Cloud API allows freeform text
//     only within 24h of the contact's last inbound message. Outside the
//     window we MUST send a template (HSM) or Meta returns error 131047.
//     We fail fast here with a clear failure_code so customers learn the
//     rule from the API rather than from a debugging session.
//
//   - HSM template sends always go through regardless of window. Adapter
//     handles the Meta envelope.
package consumer

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"time"

	"github.com/com0/com0/services/dispatcher-whatsapp/internal/adapter"
	"github.com/com0/com0/services/dispatcher-whatsapp/internal/config"
	"github.com/com0/com0/services/dispatcher-whatsapp/internal/events"
	"github.com/com0/com0/services/dispatcher-whatsapp/internal/model"
	"github.com/com0/com0/services/dispatcher-whatsapp/internal/render"
	"github.com/com0/com0/services/dispatcher-whatsapp/internal/store"
	amqp "github.com/rabbitmq/amqp091-go"
	"go.uber.org/zap"
)

const freeformWindow = 24 * time.Hour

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

	reg := adapter.NewRegistry()
	if cfg.MetaPhoneID != "" && cfg.MetaAccessToken != "" {
		reg.Register(adapter.NewMetaCloud(cfg.MetaPhoneID, cfg.MetaAccessToken, cfg.MetaAPIVersion))
		log.Info("registered whatsapp adapter", zap.String("provider", "meta_wa_cloud"))
	}
	if cfg.WA360APIKey != "" {
		reg.Register(adapter.NewThreeSixtyDialog(cfg.WA360APIKey, cfg.WA360BaseURL))
		log.Info("registered whatsapp adapter", zap.String("provider", "threesixty_dialog"))
	}
	if cfg.TwilioAccountSID != "" && cfg.TwilioAuthToken != "" && cfg.TwilioWhatsAppFrom != "" {
		reg.Register(adapter.NewTwilioWA(cfg.TwilioAccountSID, cfg.TwilioAuthToken, cfg.TwilioWhatsAppFrom))
		log.Info("registered whatsapp adapter", zap.String("provider", "twilio_wa"))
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
		_ = d.Nack(false, true)
		return
	}
	if msg == nil {
		_ = d.Ack(false)
		return
	}

	wm := render.FromMessage(msg)
	if wm.Template == nil && wm.Text == "" && wm.Media == nil {
		_ = c.store.MarkFailed(ctx, msg.ID, "render_error", "empty WhatsApp payload")
		_ = d.Ack(false)
		return
	}

	// 24h freeform-window guard.
	if wm.Template == nil {
		last, err := c.store.LastInboundAt(ctx, msg.ProjectID, msg.ToIdentifier)
		if err != nil {
			log.Warn("inbound lookup", zap.Error(err))
			_ = d.Nack(false, true)
			return
		}
		if last.IsZero() || time.Since(last) > freeformWindow {
			reason := "outside 24h customer-care window — send a WhatsApp template (HSM) instead"
			_ = c.store.MarkFailed(ctx, msg.ID, "wa_window_closed", reason)
			_ = c.store.AppendEvent(ctx, msg.ID, "FAILED", "dispatcher", map[string]any{
				"reason": "wa_window_closed", "lastInboundAt": last,
			})
			c.events.Publish(ctx, events.MessageEvent{
				MessageID: msg.ID, TenantID: msg.TenantID, ProjectID: msg.ProjectID,
				Channel: msg.Channel, Kind: "FAILED", Status: "FAILED",
				OccurredAt: time.Now().UTC(),
				Details:    map[string]any{"reason": "wa_window_closed"},
			})
			_ = d.Ack(false)
			return
		}
	}

	providers, err := c.store.ListProviders(ctx, msg.ProjectID, msg.Channel)
	if err != nil {
		_ = d.Nack(false, true)
		return
	}
	if len(providers) == 0 {
		_ = c.store.MarkFailed(ctx, msg.ID, "no_provider", "no enabled providers for WhatsApp")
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
			continue
		}

		sendCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
		result, sendErr := ad.Send(sendCtx, wm)
		cancel()

		if sendErr == nil {
			_ = c.store.MarkSent(ctx, msg.ID, ad.Name(), result.ProviderMessageID, 0)
			_ = c.store.AppendEvent(ctx, msg.ID, "PROVIDER_ACCEPTED", "dispatcher", map[string]any{
				"provider":          ad.Name(),
				"providerMessageId": result.ProviderMessageID,
				"isTemplate":        wm.Template != nil,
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
				zap.Bool("template", wm.Template != nil),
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
				Provider: ad.Name(), OccurredAt: time.Now().UTC(),
				Details: map[string]any{"error": sendErr.Error()},
			})
			_ = d.Ack(false)
			return
		}
		lastTransientErr = sendErr
	}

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
