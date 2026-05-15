// Package kafka — thin wrappers around franz-go for the consumer + producer
// used by inbound-event-consumer.
package kafka

import (
	"context"
	"strings"
	"time"

	"github.com/twmb/franz-go/pkg/kgo"
	"go.uber.org/zap"
)

// HandlerFunc receives one record + its source topic. Returning an error
// causes the consumer to retry that fetch (no offset commit).
type HandlerFunc func(ctx context.Context, topic string, key, value []byte) error

type Consumer struct {
	cl  *kgo.Client
	log *zap.Logger
}

func NewConsumer(ctx context.Context, brokersCSV, group string, topics []string, log *zap.Logger) (*Consumer, error) {
	cl, err := kgo.NewClient(
		kgo.SeedBrokers(strings.Split(brokersCSV, ",")...),
		kgo.ConsumerGroup(group),
		kgo.ConsumeTopics(topics...),
		kgo.DisableAutoCommit(), // we commit manually after the handler succeeds
		kgo.SessionTimeout(20*time.Second),
		kgo.AllowAutoTopicCreation(),
	)
	if err != nil {
		return nil, err
	}
	if err := cl.Ping(ctx); err != nil {
		cl.Close()
		return nil, err
	}
	return &Consumer{cl: cl, log: log}, nil
}

func (c *Consumer) Close() { c.cl.Close() }

func (c *Consumer) Run(ctx context.Context, h HandlerFunc) error {
	for {
		fetches := c.cl.PollFetches(ctx)
		if errs := fetches.Errors(); len(errs) > 0 {
			for _, e := range errs {
				if ctx.Err() != nil {
					return ctx.Err()
				}
				c.log.Warn("fetch", zap.String("topic", e.Topic), zap.Error(e.Err))
			}
			continue
		}
		var success int
		fetches.EachRecord(func(r *kgo.Record) {
			if err := h(ctx, r.Topic, r.Key, r.Value); err != nil {
				c.log.Warn("handler", zap.String("topic", r.Topic), zap.Error(err))
				return
			}
			success++
		})
		if success > 0 {
			if err := c.cl.CommitUncommittedOffsets(ctx); err != nil {
				c.log.Warn("commit", zap.Error(err))
			}
		}
	}
}

// Producer is the outbound Kafka emitter used to re-publish normalized
// MessageEvents on com0.events.message.v1 once we've persisted the receipt.
type Producer struct {
	cl  *kgo.Client
	log *zap.Logger
}

func NewProducer(ctx context.Context, brokersCSV string, log *zap.Logger) (*Producer, error) {
	cl, err := kgo.NewClient(
		kgo.SeedBrokers(strings.Split(brokersCSV, ",")...),
		kgo.ProducerLinger(50*time.Millisecond),
		kgo.RequestRetries(8),
		kgo.AllowAutoTopicCreation(),
	)
	if err != nil {
		return nil, err
	}
	if err := cl.Ping(ctx); err != nil {
		cl.Close()
		return nil, err
	}
	return &Producer{cl: cl, log: log}, nil
}

func (p *Producer) Close() { p.cl.Close() }

func (p *Producer) Publish(ctx context.Context, topic, key string, payload []byte) {
	rec := &kgo.Record{Topic: topic, Key: []byte(key), Value: payload}
	p.cl.Produce(ctx, rec, func(_ *kgo.Record, err error) {
		if err != nil {
			p.log.Warn("kafka produce", zap.String("topic", topic), zap.Error(err))
		}
	})
}
