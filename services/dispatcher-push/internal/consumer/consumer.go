// Package consumer — RabbitMQ consumer + per-device fan-out for push.
//
// One logical Message → N physical sends (one per registered device token).
// Per-device failures don't fail the parent Message; we record per-device
// outcomes in message_events.details_json and only mark the Message FAILED
// when zero devices accept.
//
// Token cleanup: when a provider says "this token doesn't exist anymore"
// (FCM: not-registered; APNs: BadDeviceToken / Unregistered) we mark the
// ContactDevice row invalid_at = NOW() so future sends skip it. Without
// this, every campaign drags 5–20% wasted sends to dead tokens.
package consumer

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"time"

	"github.com/com0/com0/services/dispatcher-push/internal/adapter"
	"github.com/com0/com0/services/dispatcher-push/internal/config"
	"github.com/com0/com0/services/dispatcher-push/internal/events"
	"github.com/com0/com0/services/dispatcher-push/internal/model"
	"github.com/com0/com0/services/dispatcher-push/internal/render"
	"github.com/com0/com0/services/dispatcher-push/internal/store"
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
	if cfg.FCMCredentialsPath != "" && cfg.FCMProjectID != "" {
		fcm, err := adapter.NewFCM(ctx, cfg.FCMCredentialsPath, cfg.FCMProjectID)
		if err != nil {
			log.Warn("fcm init", zap.Error(err))
		} else {
			reg.Register(fcm)
			log.Info("registered push adapter", zap.String("provider", "fcm"))
		}
	}
	if cfg.APNSAuthKey != "" && cfg.APNSKeyID != "" && cfg.APNSTeamID != "" && cfg.APNSBundleID != "" {
		apns, err := adapter.NewAPNS(cfg.APNSAuthKey, cfg.APNSKeyID, cfg.APNSTeamID, cfg.APNSBundleID, cfg.APNSProduction)
		if err != nil {
			log.Warn("apns init", zap.Error(err))
		} else {
			reg.Register(apns)
			log.Info("registered push adapter", zap.String("provider", "apns"))
		}
	}
	if cfg.VAPIDPrivateKey != "" && cfg.VAPIDPublicKey != "" {
		wp, err := adapter.NewWebPush(cfg.VAPIDPrivateKey, cfg.VAPIDPublicKey, cfg.VAPIDSubject)
		if err != nil {
			log.Warn("webpush init", zap.Error(err))
		} else {
			reg.Register(wp)
			log.Info("registered push adapter", zap.String("provider", "webpush"))
		}
	}
	if cfg.HuaweiAppID != "" && cfg.HuaweiAppSecret != "" {
		reg.Register(adapter.NewHuaweiAdapter(cfg.HuaweiAppID, cfg.HuaweiAppSecret))
		log.Info("registered push adapter", zap.String("provider", "huawei"))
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

type deviceResult struct {
	DeviceID          string `json:"deviceId"`
	Platform          string `json:"platform"`
	Provider          string `json:"provider"`
	ProviderMessageID string `json:"providerMessageId,omitempty"`
	StatusCode        int    `json:"statusCode,omitempty"`
	Error             string `json:"error,omitempty"`
	TokenInvalid      bool   `json:"tokenInvalid,omitempty"`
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

	base := render.Base(msg)
	if base.Body == "" && base.Title == "" {
		_ = c.store.MarkFailed(ctx, msg.ID, "render_error", "empty push payload")
		_ = d.Ack(false)
		return
	}

	devices, err := c.store.ResolveDevices(ctx, msg.ContactID, msg.ToIdentifier)
	if err != nil {
		log.Warn("resolve devices", zap.Error(err))
		_ = d.Nack(false, true)
		return
	}
	if len(devices) == 0 {
		_ = c.store.MarkFailed(ctx, msg.ID, "no_device", "no live devices for recipient")
		_ = d.Ack(false)
		return
	}

	results := make([]deviceResult, 0, len(devices))
	successIDs := make([]string, 0, len(devices))
	var transientHits int

	for _, dev := range devices {
		ad := c.registry.ForPlatform(dev.Platform)
		if ad == nil {
			results = append(results, deviceResult{
				DeviceID: dev.ID, Platform: dev.Platform, Error: "no adapter for platform",
			})
			continue
		}
		pm := *base
		pm.Token = dev.Token
		pm.Platform = dev.Platform

		sendCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
		res, sendErr := ad.Send(sendCtx, &pm)
		cancel()

		dr := deviceResult{DeviceID: dev.ID, Platform: dev.Platform, Provider: ad.Name()}

		switch {
		case sendErr == nil && res != nil:
			dr.ProviderMessageID = res.ProviderMessageID
			dr.StatusCode = res.StatusCode
			results = append(results, dr)
			successIDs = append(successIDs, res.ProviderMessageID)
		case errors.Is(sendErr, adapter.ErrTokenInvalid) || (res != nil && res.TokenInvalid):
			dr.TokenInvalid = true
			dr.Error = sendErr.Error()
			results = append(results, dr)
			if err := c.store.MarkDeviceInvalid(ctx, dev.ID); err != nil {
				log.Warn("mark device invalid", zap.Error(err))
			}
		case errors.Is(sendErr, adapter.ErrPermanent) || !ad.IsTransient(sendErr):
			dr.Error = sendErr.Error()
			results = append(results, dr)
		default:
			dr.Error = sendErr.Error()
			results = append(results, dr)
			transientHits++
		}
	}

	if len(successIDs) > 0 {
		_ = c.store.MarkSent(ctx, msg.ID, successIDs)
		_ = c.store.AppendEvent(ctx, msg.ID, "PROVIDER_ACCEPTED", "dispatcher", map[string]any{
			"devicesAccepted": len(successIDs),
			"devicesTotal":    len(devices),
			"results":         results,
		})
		c.events.Publish(ctx, events.MessageEvent{
			MessageID: msg.ID, TenantID: msg.TenantID, ProjectID: msg.ProjectID,
			Channel: msg.Channel, Kind: "PROVIDER_ACCEPTED", Status: "SENT_TO_PROVIDER",
			OccurredAt: time.Now().UTC(),
			Details: map[string]any{
				"devicesAccepted": len(successIDs), "devicesTotal": len(devices),
			},
		})
		log.Info("push fan-out complete",
			zap.Int("devices", len(devices)),
			zap.Int("accepted", len(successIDs)),
			zap.Duration("elapsed", time.Since(start)),
		)
		_ = d.Ack(false)
		return
	}

	// No device accepted. If at least one was transient, requeue; otherwise
	// the failure is final.
	if transientHits > 0 && msg.AttemptCount < 8 {
		log.Warn("all devices transient, requeueing", zap.Int("attempt", msg.AttemptCount))
		time.Sleep(time.Duration(msg.AttemptCount) * 500 * time.Millisecond)
		_ = d.Nack(false, true)
		return
	}

	_ = c.store.MarkFailed(ctx, msg.ID, "all_devices_failed", "every device rejected the push")
	_ = c.store.AppendEvent(ctx, msg.ID, "FAILED", "dispatcher", map[string]any{
		"devicesTotal": len(devices), "results": results,
	})
	c.events.Publish(ctx, events.MessageEvent{
		MessageID: msg.ID, TenantID: msg.TenantID, ProjectID: msg.ProjectID,
		Channel: msg.Channel, Kind: "FAILED", Status: "FAILED",
		OccurredAt: time.Now().UTC(),
		Details:    map[string]any{"results": results},
	})
	_ = d.Ack(false)
}
