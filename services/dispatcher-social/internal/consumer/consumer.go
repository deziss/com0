// Package consumer — RabbitMQ consumer for all social-DM channels.
//
// Routes by job.Channel (which is also the AMQP routing key) into the
// matching adapter. Same DB-backed flow as the email/SMS dispatchers:
// load → render → adapter.Send → MarkSent / MarkFailed → MessageEvent +
// Kafka emit.
package consumer

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"time"

	"github.com/com0/com0/services/dispatcher-social/internal/adapter"
	"github.com/com0/com0/services/dispatcher-social/internal/config"
	"github.com/com0/com0/services/dispatcher-social/internal/events"
	"github.com/com0/com0/services/dispatcher-social/internal/model"
	"github.com/com0/com0/services/dispatcher-social/internal/render"
	"github.com/com0/com0/services/dispatcher-social/internal/store"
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
	for _, key := range []string{"telegram", "line", "instagram", "messenger", "discord"} {
		if err := ch.QueueBind(cfg.Queue, key, cfg.Exchange, false, nil); err != nil {
			return nil, err
		}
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
	if cfg.TelegramBotToken != "" {
		reg.Register(adapter.NewTelegram(cfg.TelegramBotToken))
		log.Info("registered social adapter", zap.String("channel", "TELEGRAM"))
	}
	if cfg.LineChannelToken != "" {
		reg.Register(adapter.NewLINE(cfg.LineChannelToken))
		log.Info("registered social adapter", zap.String("channel", "LINE"))
	}
	if cfg.IGAccessToken != "" {
		reg.Register(adapter.NewInstagram(cfg.IGAccessToken, cfg.IGPageID))
		log.Info("registered social adapter", zap.String("channel", "INSTAGRAM"))
	}
	if cfg.MessengerToken != "" {
		reg.Register(adapter.NewMessenger(cfg.MessengerToken))
		log.Info("registered social adapter", zap.String("channel", "MESSENGER"))
	}
	if cfg.DiscordBotToken != "" {
		reg.Register(adapter.NewDiscord(cfg.DiscordBotToken))
		log.Info("registered social adapter", zap.String("channel", "DISCORD"))
	}
	if cfg.SlackBotToken != "" {
		reg.Register(adapter.NewSlackConnect(cfg.SlackBotToken))
		log.Info("registered social adapter", zap.String("channel", "SLACK"))
	}
	if cfg.XBearerToken != "" {
		reg.Register(adapter.NewX(cfg.XBearerToken))
		log.Info("registered social adapter", zap.String("channel", "X"))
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
	log := c.log.With(
		zap.String("messageId", job.MessageID),
		zap.String("channel", job.Channel),
		zap.Int("worker", worker),
	)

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

	ad, err := c.registry.For(msg.Channel)
	if err != nil {
		_ = c.store.MarkFailed(ctx, msg.ID, "no_provider", "no adapter registered for "+msg.Channel)
		_ = d.Ack(false)
		return
	}

	sm := render.FromMessage(msg)
	if sm.Text == "" && sm.MediaURL == "" {
		_ = c.store.MarkFailed(ctx, msg.ID, "render_error", "empty social payload")
		_ = d.Ack(false)
		return
	}

	sendCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	result, sendErr := ad.Send(sendCtx, sm)
	cancel()

	if sendErr == nil {
		_ = c.store.MarkSent(ctx, msg.ID, ad.Channel(), result.ProviderMessageID)
		_ = c.store.AppendEvent(ctx, msg.ID, "PROVIDER_ACCEPTED", "dispatcher", map[string]any{
			"channel":           ad.Channel(),
			"providerMessageId": result.ProviderMessageID,
		})
		c.events.Publish(ctx, events.MessageEvent{
			MessageID: msg.ID, TenantID: msg.TenantID, ProjectID: msg.ProjectID,
			Channel: ad.Channel(), Kind: "PROVIDER_ACCEPTED", Status: "SENT_TO_PROVIDER",
			Provider:          ad.Channel(),
			ProviderMessageID: result.ProviderMessageID,
			OccurredAt:        time.Now().UTC(),
		})
		log.Info("sent",
			zap.String("providerMessageId", result.ProviderMessageID),
			zap.Duration("elapsed", time.Since(start)))
		_ = d.Ack(false)
		return
	}

	if errors.Is(sendErr, adapter.ErrPermanent) || !ad.IsTransient(sendErr) {
		_ = c.store.MarkFailed(ctx, msg.ID, "provider_rejected", sendErr.Error())
		c.events.Publish(ctx, events.MessageEvent{
			MessageID: msg.ID, TenantID: msg.TenantID, ProjectID: msg.ProjectID,
			Channel: ad.Channel(), Kind: "PROVIDER_REJECTED", Status: "FAILED",
			Provider:   ad.Channel(),
			OccurredAt: time.Now().UTC(),
			Details:    map[string]any{"error": sendErr.Error()},
		})
		_ = d.Ack(false)
		return
	}

	log.Warn("transient error, requeueing", zap.Error(sendErr))
	time.Sleep(time.Duration(min(msg.AttemptCount, 8)) * 500 * time.Millisecond)
	_ = d.Nack(false, true)
}

func min(a, b int) int {
	if a < b {
		return a
	}
	return b
}
