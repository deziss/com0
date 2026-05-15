// Package kafka — manual-commit consumer.
//
// We hold offsets until the ingest pipeline confirms a successful flush.
// Practically that means: PollFetches → buffer N records → Bulk to
// OpenSearch → on success, CommitUncommittedOffsets. A crash mid-flush
// just replays from the last committed offset.
package kafka

import (
	"context"
	"strings"
	"time"

	"github.com/twmb/franz-go/pkg/kgo"
	"go.uber.org/zap"
)

type HandlerFunc func(ctx context.Context, batch []*kgo.Record) error

type Consumer struct {
	cl  *kgo.Client
	log *zap.Logger
}

func NewConsumer(ctx context.Context, brokersCSV, group string, topics []string, log *zap.Logger) (*Consumer, error) {
	cl, err := kgo.NewClient(
		kgo.SeedBrokers(strings.Split(brokersCSV, ",")...),
		kgo.ConsumerGroup(group),
		kgo.ConsumeTopics(topics...),
		kgo.DisableAutoCommit(),
		kgo.FetchMaxBytes(20*1024*1024),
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

// Run polls Kafka and hands every fetched batch to the ingest pipeline.
// We commit offsets only on a successful handler call.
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
		records := make([]*kgo.Record, 0, fetches.NumRecords())
		fetches.EachRecord(func(r *kgo.Record) { records = append(records, r) })
		if len(records) == 0 {
			continue
		}
		if err := h(ctx, records); err != nil {
			c.log.Warn("ingest batch failed; offsets stay uncommitted", zap.Error(err))
			// Backoff before the next poll to give OpenSearch time to recover.
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(2 * time.Second):
			}
			continue
		}
		if err := c.cl.CommitUncommittedOffsets(ctx); err != nil {
			c.log.Warn("commit offsets", zap.Error(err))
		}
	}
}
