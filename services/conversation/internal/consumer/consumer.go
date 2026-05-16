// RabbitMQ consumer for `com0.conversation.events`.
//
// Producer side (inbound-event-consumer + outbox publisher) fans every
// message-state change to this queue. We ack on successful thread
// attachment, nack-requeue on transient store errors, and dead-letter
// (manual ack) on permanent failures (bad UUIDs, missing tenant, etc.).

package consumer

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	amqp "github.com/rabbitmq/amqp091-go"
	"go.uber.org/zap"

	"github.com/com0/com0/services/conversation/internal/config"
	"github.com/com0/com0/services/conversation/internal/threader"
)

type Consumer struct {
	conn    *amqp.Connection
	ch      *amqp.Channel
	queue   string
	thread  *threader.Threader
	log     *zap.Logger
	prefetch int
}

func New(cfg config.Config, th *threader.Threader, log *zap.Logger) (*Consumer, error) {
	th.Configure(cfg.ThreadResetWindow, cfg.DedupTTL)

	conn, err := amqp.Dial(cfg.RabbitURL)
	if err != nil {
		return nil, err
	}
	ch, err := conn.Channel()
	if err != nil {
		_ = conn.Close()
		return nil, err
	}
	// Declare passively (the gateway provisions queues at deploy time).
	_, err = ch.QueueDeclare(cfg.QueueName, true, false, false, false, nil)
	if err != nil {
		_ = ch.Close()
		_ = conn.Close()
		return nil, err
	}
	if err := ch.Qos(50, 0, false); err != nil {
		_ = ch.Close()
		_ = conn.Close()
		return nil, err
	}
	return &Consumer{
		conn: conn, ch: ch, queue: cfg.QueueName,
		thread: th, log: log, prefetch: 50,
	}, nil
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
				return errors.New("consumer channel closed")
			}
			c.handle(ctx, msg)
		}
	}
}

func (c *Consumer) handle(ctx context.Context, msg amqp.Delivery) {
	hCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()

	var evt threader.MessageEvent
	if err := json.Unmarshal(msg.Body, &evt); err != nil {
		// Malformed event — drop, don't requeue.
		c.log.Warn("dropping malformed message event", zap.Error(err))
		_ = msg.Ack(false)
		return
	}
	if _, _, err := c.thread.OnMessage(hCtx, evt); err != nil {
		// Permanent (bad UUID etc.) — drop. Transient (db down) — requeue.
		if isTransient(err) {
			c.log.Warn("transient threader error; requeueing", zap.Error(err))
			_ = msg.Nack(false, true)
			return
		}
		c.log.Warn("permanent threader error; dropping", zap.Error(err))
		_ = msg.Ack(false)
		return
	}
	_ = msg.Ack(false)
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

// isTransient distinguishes "retry me later" errors (DB outage, lock
// contention) from "I'm a bad message" errors (parse failures, missing
// required fields). We keep the predicate conservative — if we're unsure
// we treat the error as transient so nothing is silently dropped.
func isTransient(err error) bool {
	if err == nil {
		return false
	}
	s := err.Error()
	// Bad-message markers we deliberately match.
	for _, marker := range []string{
		"invalid UUID",
		"messageId, tenantId, and projectId are required",
	} {
		if contains(s, marker) {
			return false
		}
	}
	return true
}

func contains(haystack, needle string) bool {
	return len(needle) > 0 && len(haystack) >= len(needle) &&
		(indexOf(haystack, needle) >= 0)
}

func indexOf(haystack, needle string) int {
	for i := 0; i+len(needle) <= len(haystack); i++ {
		if haystack[i:i+len(needle)] == needle {
			return i
		}
	}
	return -1
}
