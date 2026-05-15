// Package presence tracks who's online + who's currently typing in a
// conversation. Backed by Redis with TTLs so a node crash never leaves
// stale "online" markers; the data here is ephemeral by design.
//
// Two surfaces:
//
//   • Presence — per-(project, contact) "online | away | offline".
//     Updated on connect/disconnect + on heartbeat.
//
//   • Typing  — per-(conversation, contact) "is typing right now".
//     Updated by client `typing.start` events; auto-expires after 8s.
//
// Both surfaces emit Redis pub/sub events so the realtime hub fans
// out changes to every connected client subscribed to the relevant
// scope. The Redis keys are designed for O(1) reads + O(N) scans
// over a small set (the people in a conversation), so there is no
// secondary index.
//
// Key shapes:
//
//   p:{tenant}:{project}:{contact}      string  state (TTL = heartbeatWindow*3)
//   t:{tenant}:{project}:{conv}:{contact} string set member (TTL = typingWindow)
//   pubsub: presence:{tenant}:{project}      → JSON {contact, state}
//   pubsub: typing:{tenant}:{project}:{conv} → JSON {contact, isTyping}

package presence

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/redis/go-redis/v9"
)

const (
	// Clients heartbeat every ~25s; mark them offline if we miss 3.
	heartbeatWindow = 25 * time.Second
	presenceTTL     = 3 * heartbeatWindow

	// Typing indicators auto-clear if the client doesn't refresh them.
	// 8s is comfortably longer than a typical typing pause.
	typingTTL = 8 * time.Second
)

type State string

const (
	StateOnline  State = "ONLINE"
	StateAway    State = "AWAY"
	StateOffline State = "OFFLINE"
)

type Service struct {
	rdb *redis.Client
}

func New(rdb *redis.Client) *Service {
	return &Service{rdb: rdb}
}

// SetOnline marks the contact online + publishes the change. Idempotent —
// repeated calls just refresh the TTL.
func (s *Service) SetOnline(ctx context.Context, scope Scope, contactID string) error {
	return s.set(ctx, scope, contactID, StateOnline, presenceTTL)
}

// SetAway preserves the key but lowers state. Useful for clients that
// detect blur but stay connected.
func (s *Service) SetAway(ctx context.Context, scope Scope, contactID string) error {
	return s.set(ctx, scope, contactID, StateAway, presenceTTL)
}

// Heartbeat refreshes the TTL without changing state. The realtime hub
// calls this on every WS pong so a long-running session doesn't drop
// to OFFLINE just because nothing happened in the last minute.
func (s *Service) Heartbeat(ctx context.Context, scope Scope, contactID string) error {
	key := presenceKey(scope, contactID)
	return s.rdb.Expire(ctx, key, presenceTTL).Err()
}

// Disconnect proactively flips the contact OFFLINE and clears any
// stale typing markers across all of the scopes' conversations.
// We don't try to find the typing keys via SCAN (too expensive); the
// typing TTL handles it within typingTTL.
func (s *Service) Disconnect(ctx context.Context, scope Scope, contactID string) error {
	if err := s.set(ctx, scope, contactID, StateOffline, time.Minute); err != nil {
		return err
	}
	return nil
}

// State returns the current state for a contact, or StateOffline if
// the key has expired.
func (s *Service) State(ctx context.Context, scope Scope, contactID string) (State, error) {
	v, err := s.rdb.Get(ctx, presenceKey(scope, contactID)).Result()
	if err == redis.Nil {
		return StateOffline, nil
	}
	if err != nil {
		return StateOffline, err
	}
	return State(v), nil
}

// Bulk reads many contacts at once — used by the conversation pane to
// render the avatar dots in one round-trip.
func (s *Service) States(ctx context.Context, scope Scope, contactIDs []string) (map[string]State, error) {
	if len(contactIDs) == 0 {
		return map[string]State{}, nil
	}
	keys := make([]string, len(contactIDs))
	for i, id := range contactIDs {
		keys[i] = presenceKey(scope, id)
	}
	vals, err := s.rdb.MGet(ctx, keys...).Result()
	if err != nil {
		return nil, err
	}
	out := make(map[string]State, len(contactIDs))
	for i, v := range vals {
		if v == nil {
			out[contactIDs[i]] = StateOffline
			continue
		}
		out[contactIDs[i]] = State(fmt.Sprint(v))
	}
	return out, nil
}

// ---------- Typing -------------------------------------------------------

// StartTyping marks the contact as typing in a conversation. Clients
// should call this on each keystroke (debounced to once per ~3s);
// the TTL takes care of clearing.
func (s *Service) StartTyping(ctx context.Context, scope Scope, conversationID, contactID string) error {
	key := typingKey(scope, conversationID, contactID)
	if err := s.rdb.Set(ctx, key, "1", typingTTL).Err(); err != nil {
		return err
	}
	return s.publishTyping(ctx, scope, conversationID, contactID, true)
}

// StopTyping is called explicitly when the client clears the input box
// or sends the message. Letting the TTL handle it is also fine.
func (s *Service) StopTyping(ctx context.Context, scope Scope, conversationID, contactID string) error {
	if err := s.rdb.Del(ctx, typingKey(scope, conversationID, contactID)).Err(); err != nil && err != redis.Nil {
		return err
	}
	return s.publishTyping(ctx, scope, conversationID, contactID, false)
}

// CurrentlyTyping returns the set of contact ids currently typing in a
// given conversation. Computed via SCAN over the typing key namespace
// — small set (≤ a handful of participants), so the cost is fine.
func (s *Service) CurrentlyTyping(ctx context.Context, scope Scope, conversationID string) ([]string, error) {
	pattern := typingKeyPattern(scope, conversationID)
	var typers []string
	iter := s.rdb.Scan(ctx, 0, pattern, 100).Iterator()
	for iter.Next(ctx) {
		k := iter.Val()
		// Last segment of the key is the contact id.
		typers = append(typers, lastColon(k))
	}
	if err := iter.Err(); err != nil {
		return nil, err
	}
	return typers, nil
}

// ---------- Pub/sub -------------------------------------------------------

func (s *Service) PresenceChannel(scope Scope) string {
	return fmt.Sprintf("presence:%s:%s", scope.TenantID, scope.ProjectID)
}

func (s *Service) TypingChannel(scope Scope, conversationID string) string {
	return fmt.Sprintf("typing:%s:%s:%s", scope.TenantID, scope.ProjectID, conversationID)
}

// ---------- Internals -----------------------------------------------------

type Scope struct {
	TenantID  string
	ProjectID string
}

type presenceEvent struct {
	Contact string `json:"contact"`
	State   State  `json:"state"`
}

type typingEvent struct {
	Contact   string `json:"contact"`
	IsTyping  bool   `json:"isTyping"`
}

func (s *Service) set(ctx context.Context, scope Scope, contactID string, state State, ttl time.Duration) error {
	key := presenceKey(scope, contactID)
	if err := s.rdb.Set(ctx, key, string(state), ttl).Err(); err != nil {
		return err
	}
	payload, err := json.Marshal(presenceEvent{Contact: contactID, State: state})
	if err != nil {
		return err
	}
	return s.rdb.Publish(ctx, s.PresenceChannel(scope), payload).Err()
}

func (s *Service) publishTyping(
	ctx context.Context,
	scope Scope,
	conversationID, contactID string,
	isTyping bool,
) error {
	payload, err := json.Marshal(typingEvent{Contact: contactID, IsTyping: isTyping})
	if err != nil {
		return err
	}
	return s.rdb.Publish(ctx, s.TypingChannel(scope, conversationID), payload).Err()
}

func presenceKey(scope Scope, contactID string) string {
	return fmt.Sprintf("p:%s:%s:%s", scope.TenantID, scope.ProjectID, contactID)
}

func typingKey(scope Scope, conversationID, contactID string) string {
	return fmt.Sprintf("t:%s:%s:%s:%s", scope.TenantID, scope.ProjectID, conversationID, contactID)
}

func typingKeyPattern(scope Scope, conversationID string) string {
	return fmt.Sprintf("t:%s:%s:%s:*", scope.TenantID, scope.ProjectID, conversationID)
}

func lastColon(s string) string {
	for i := len(s) - 1; i >= 0; i-- {
		if s[i] == ':' {
			return s[i+1:]
		}
	}
	return s
}
