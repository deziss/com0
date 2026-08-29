// Package consumer — RabbitMQ consumer + outbound-call placement for voice.
//
// Same shape as the email/SMS consumers. Channel-specific notes:
//
//   - We don't render TwiML here. The carrier hits inbound-receiver after
//     it dials, and that service compiles the IVR flow against per-call
//     params (CallSid, From, To). This service's job is purely "tell the
//     carrier to dial X with instructions at URL Y".
//
//   - Status callback URL is built once and reused; carriers POST call
//     lifecycle events to inbound-receiver, which feeds back into our
//     existing message-status update path.
package consumer

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"time"

	"github.com/com0/com0/services/dispatcher-voice/internal/adapter"
	"github.com/com0/com0/services/dispatcher-voice/internal/config"
	"github.com/com0/com0/services/dispatcher-voice/internal/events"
	"github.com/com0/com0/services/dispatcher-voice/internal/model"
	"github.com/com0/com0/services/dispatcher-voice/internal/render"
	"github.com/com0/com0/services/dispatcher-voice/internal/store"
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

	reg := adapter.NewRegistry()
	if cfg.TwilioAccountSID != "" && cfg.TwilioAuthToken != "" {
		reg.Register(adapter.NewTwilio(cfg.TwilioAccountSID, cfg.TwilioAuthToken))
		log.Info("registered voice adapter", zap.String("provider", "twilio_voice"))
	}
	if cfg.VonageAppID != "" {
		reg.Register(adapter.NewVonageVoice(cfg.VonageAppID, nil))
		log.Info("registered voice adapter", zap.String("provider", "vonage_voice"))
	}
	if cfg.TelnyxAPIKey != "" {
		reg.Register(adapter.NewTelnyx(cfg.TelnyxAPIKey, cfg.TelnyxConnection))
		log.Info("registered voice adapter", zap.String("provider", "telnyx_voice"))
	}
	if cfg.PlivoAuthID != "" && cfg.PlivoAuthToken != "" {
		reg.Register(adapter.NewPlivo(cfg.PlivoAuthID, cfg.PlivoAuthToken))
		log.Info("registered voice adapter", zap.String("provider", "plivo_voice"))
	}
	switch cfg.SIPKind {
	case "asterisk":
		reg.Register(adapter.NewAsterisk(cfg.SIPBaseURL, cfg.SIPUser, cfg.SIPPass, cfg.SIPContext))
		log.Info("registered voice adapter", zap.String("provider", "asterisk"))
	case "freeswitch":
		reg.Register(adapter.NewFreeSWITCH(cfg.SIPBaseURL, cfg.SIPUser, cfg.SIPPass, cfg.SIPContext))
		log.Info("registered voice adapter", zap.String("provider", "freeswitch"))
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

	call, err := render.FromMessage(msg, c.cfg.PublicBaseURL, "/webhooks/twilio/voice")
	if err != nil {
		_ = c.store.MarkFailed(ctx, msg.ID, "render_error", err.Error())
		_ = d.Ack(false)
		return
	}

	providers, err := c.store.ListProviders(ctx, msg.ProjectID)
	if err != nil {
		_ = d.Nack(false, true)
		return
	}
	if len(providers) == 0 {
		_ = c.store.MarkFailed(ctx, msg.ID, "no_provider", "no enabled voice providers")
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
		result, sendErr := ad.PlaceCall(sendCtx, call)
		cancel()

		if sendErr == nil {
			_ = c.store.MarkSent(ctx, msg.ID, ad.Name(), result.ProviderCallID)
			_ = c.store.AppendEvent(ctx, msg.ID, "PROVIDER_ACCEPTED", "dispatcher", map[string]any{
				"provider": ad.Name(),
				"callSid":  result.ProviderCallID,
				"flowUrl":  call.FlowURL,
			})
			c.events.Publish(ctx, events.MessageEvent{
				MessageID: msg.ID, TenantID: msg.TenantID, ProjectID: msg.ProjectID,
				Channel: "VOICE", Kind: "PROVIDER_ACCEPTED", Status: "SENT_TO_PROVIDER",
				Provider: ad.Name(), ProviderMessageID: result.ProviderCallID,
				OccurredAt: time.Now().UTC(),
			})
			log.Info("call placed",
				zap.String("provider", ad.Name()),
				zap.String("callSid", result.ProviderCallID),
				zap.Duration("elapsed", time.Since(start)))
			_ = d.Ack(false)
			return
		}

		if errors.Is(sendErr, adapter.ErrPermanent) || !ad.IsTransient(sendErr) {
			_ = c.store.MarkFailed(ctx, msg.ID, "provider_rejected", sendErr.Error())
			c.events.Publish(ctx, events.MessageEvent{
				MessageID: msg.ID, TenantID: msg.TenantID, ProjectID: msg.ProjectID,
				Channel: "VOICE", Kind: "PROVIDER_REJECTED", Status: "FAILED",
				Provider: ad.Name(), OccurredAt: time.Now().UTC(),
				Details: map[string]any{"error": sendErr.Error()},
			})
			_ = d.Ack(false)
			return
		}
		lastTransientErr = sendErr
	}

	log.Warn("all voice providers transient, requeueing", zap.Error(lastTransientErr))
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
