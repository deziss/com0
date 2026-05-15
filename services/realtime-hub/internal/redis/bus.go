// Package redis implements the cluster-wide pub/sub bus that lets multiple
// realtime-hub pods share connections. Every locally-connected client
// subscribes to its rooms; published events for those rooms are decoded and
// forwarded to whichever pod holds the live socket.
//
// Channel naming convention:
//
//	com0:rt:tenant:<tenantId>
//	com0:rt:project:<projectId>
//	com0:rt:conversation:<conversationId>
//	com0:rt:user:<userId>
//	com0:rt:rtc:<sessionId>      (WebRTC signaling)
package redis

import (
	"context"
	"encoding/json"
	"fmt"
	"sync"

	"github.com/redis/go-redis/v9"
	"go.uber.org/zap"
)

const channelPrefix = "com0:rt:"

type Bus struct {
	rdb    *redis.Client
	log    *zap.Logger
	mu     sync.RWMutex
	subs   map[string]map[chan<- Envelope]struct{}
	pubsub *redis.PubSub
}

type Envelope struct {
	Room    string          `json:"room"`
	Topic   string          `json:"topic"`
	Payload json.RawMessage `json:"payload"`
}

func NewBus(ctx context.Context, redisURL string, log *zap.Logger) (*Bus, error) {
	opts, err := redis.ParseURL(redisURL)
	if err != nil {
		return nil, err
	}
	rdb := redis.NewClient(opts)
	if err := rdb.Ping(ctx).Err(); err != nil {
		_ = rdb.Close()
		return nil, fmt.Errorf("redis ping: %w", err)
	}
	bus := &Bus{
		rdb:    rdb,
		log:    log,
		subs:   make(map[string]map[chan<- Envelope]struct{}),
		pubsub: rdb.PSubscribe(ctx, channelPrefix+"*"),
	}
	go bus.dispatch(ctx)
	return bus, nil
}

func (b *Bus) Close() error {
	_ = b.pubsub.Close()
	return b.rdb.Close()
}

func (b *Bus) Publish(ctx context.Context, room string, env Envelope) error {
	env.Room = room
	buf, err := json.Marshal(env)
	if err != nil {
		return err
	}
	return b.rdb.Publish(ctx, channelPrefix+room, buf).Err()
}

func (b *Bus) Subscribe(room string, out chan<- Envelope) (unsubscribe func()) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.subs[room] == nil {
		b.subs[room] = make(map[chan<- Envelope]struct{})
	}
	b.subs[room][out] = struct{}{}
	return func() {
		b.mu.Lock()
		defer b.mu.Unlock()
		delete(b.subs[room], out)
		if len(b.subs[room]) == 0 {
			delete(b.subs, room)
		}
	}
}

func (b *Bus) dispatch(ctx context.Context) {
	ch := b.pubsub.Channel()
	for {
		select {
		case <-ctx.Done():
			return
		case msg, ok := <-ch:
			if !ok {
				return
			}
			room := msg.Channel[len(channelPrefix):]
			var env Envelope
			if err := json.Unmarshal([]byte(msg.Payload), &env); err != nil {
				b.log.Warn("bad envelope", zap.Error(err))
				continue
			}
			b.mu.RLock()
			subs := b.subs[room]
			for c := range subs {
				select {
				case c <- env:
				default:
					// Drop on slow consumer; the client's session loop logs.
				}
			}
			b.mu.RUnlock()
		}
	}
}
