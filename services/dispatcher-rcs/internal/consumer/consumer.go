// RabbitMQ consumer for `com0.dispatch.rcs`.
//
// On non-RCS-capable handsets we ack-drop and emit a fallback hint so
// the conversation engine re-routes to SMS. Permanent failures (bad
// payload, unreachable agent) ack-drop with a Kafka error event.

package consumer

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	amqp "github.com/rabbitmq/amqp091-go"
	"go.uber.org/zap"

	"github.com/com0/com0/services/dispatcher-rcs/internal/adapter"
	"github.com/com0/com0/services/dispatcher-rcs/internal/config"
)

type Consumer struct {
	conn  *amqp.Connection
	ch    *amqp.Channel
	queue string
	reg   *adapter.Registry
	log   *zap.Logger
}

func New(cfg config.Config, reg *adapter.Registry, log *zap.Logger) (*Consumer, error) {
	conn, err := amqp.Dial(cfg.RabbitURL)
	if err != nil {
		return nil, err
	}
	ch, err := conn.Channel()
	if err != nil {
		_ = conn.Close()
		return nil, err
	}
	if _, err := ch.QueueDeclare(cfg.QueueName, true, false, false, false, nil); err != nil {
		_ = ch.Close()
		_ = conn.Close()
		return nil, err
	}
	if err := ch.Qos(20, 0, false); err != nil {
		_ = ch.Close()
		_ = conn.Close()
		return nil, err
	}
	return &Consumer{conn: conn, ch: ch, queue: cfg.QueueName, reg: reg, log: log}, nil
}

func (c *Consumer) Run(ctx context.Context) error {
	deliveries, err := c.ch.Consume(c.queue, "", false, false, false, false, nil)
	if err != nil {
		return err
	}
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case msg, ok := <-deliveries:
			if !ok {
				return errors.New("channel closed")
			}
			c.handle(ctx, msg)
		}
	}
}

func (c *Consumer) handle(ctx context.Context, m amqp.Delivery) {
	hCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()

	var rmsg adapter.RCSMessage
	if err := json.Unmarshal(m.Body, &rmsg); err != nil {
		c.log.Warn("malformed RCS job", zap.Error(err))
		_ = m.Ack(false)
		return
	}
	a := c.reg.Default()
	if a == nil {
		c.log.Warn("no RCS adapter registered; dropping", zap.String("messageId", rmsg.MessageID))
		_ = m.Ack(false)
		return
	}

	cap, err := a.Capability(hCtx, rmsg.To)
	if err == nil && !cap.Supported {
		// Permanent fallback: ack-drop and let the conversation engine re-route.
		c.log.Info("RCS not supported on recipient; falling back to SMS",
			zap.String("to", rmsg.To), zap.String("messageId", rmsg.MessageID))
		_ = m.Ack(false)
		return
	}

	if _, err := a.Send(hCtx, &rmsg); err != nil {
		if a.IsTransient(err) {
			_ = m.Nack(false, true)
			return
		}
		c.log.Warn("permanent RCS failure", zap.Error(err))
	}
	_ = m.Ack(false)
}

func (c *Consumer) Close() error {
	if c.ch != nil {
		_ = c.ch.Close()
	}
	if c.conn != nil {
		return c.conn.Close()
	}
	return nil
}
