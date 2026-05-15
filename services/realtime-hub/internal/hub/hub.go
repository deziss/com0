// Package hub coordinates all live client sessions on this pod and bridges to
// the Redis bus for cross-pod fan-out. Sessions are lightweight goroutines.
package hub

import (
	"context"
	"encoding/json"
	"net/http"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/com0/com0/services/realtime-hub/internal/auth"
	rb "github.com/com0/com0/services/realtime-hub/internal/redis"
	"github.com/google/uuid"
	"go.uber.org/zap"
)

type Hub struct {
	bus      *rb.Bus
	log      *zap.Logger
	mu       sync.RWMutex
	sessions map[string]*Session
}

type Session struct {
	ID        string
	UserID    string
	TenantID  string
	conn      *websocket.Conn
	send      chan rb.Envelope
	rooms     map[string]func()
	closeOnce sync.Once
}

func New(bus *rb.Bus, log *zap.Logger) *Hub {
	return &Hub{bus: bus, log: log, sessions: make(map[string]*Session)}
}

func (h *Hub) Run(ctx context.Context) {
	tick := time.NewTicker(30 * time.Second)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			h.shutdown()
			return
		case <-tick.C:
			h.log.Info("hub tick", zap.Int("sessions", h.SessionCount()))
		}
	}
}

func (h *Hub) SessionCount() int {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return len(h.sessions)
}

func (h *Hub) WebSocketHandler(jwtSecret string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		claims, err := auth.VerifyJWT(r, jwtSecret)
		if err != nil {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{
			InsecureSkipVerify: true, // CORS is enforced at the gateway.
			OriginPatterns:     []string{"*"},
		})
		if err != nil {
			h.log.Warn("ws accept", zap.Error(err))
			return
		}
		s := &Session{
			ID:       uuid.NewString(),
			UserID:   claims.Subject,
			TenantID: claims.TenantID,
			conn:     conn,
			send:     make(chan rb.Envelope, 256),
			rooms:    make(map[string]func()),
		}
		h.register(s)
		defer h.unregister(s)
		// Default subscriptions: tenant + user inbox.
		s.join(h.bus, "tenant:"+claims.TenantID)
		s.join(h.bus, "user:"+claims.Subject)
		s.run(r.Context(), h.log)
	})
}

func (h *Hub) SocketIOHandler(jwtSecret string) http.Handler {
	// Engine.IO long-poll fallback + Socket.IO frame format. For the scaffold
	// we route the upgrade path to the same WebSocket handler; the long-poll
	// fallback is added during Phase 2 when restricted-network customers need
	// it. Returning the WS handler is correct for any modern browser.
	return h.WebSocketHandler(jwtSecret)
}

func (h *Hub) RTCSignalHandler(jwtSecret string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		claims, err := auth.VerifyJWT(r, jwtSecret)
		if err != nil {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{OriginPatterns: []string{"*"}})
		if err != nil {
			return
		}
		sessionID := r.URL.Query().Get("session")
		if sessionID == "" {
			_ = conn.Close(websocket.StatusPolicyViolation, "missing session")
			return
		}
		s := &Session{
			ID:       uuid.NewString(),
			UserID:   claims.Subject,
			TenantID: claims.TenantID,
			conn:     conn,
			send:     make(chan rb.Envelope, 64),
			rooms:    make(map[string]func()),
		}
		h.register(s)
		defer h.unregister(s)
		s.join(h.bus, "rtc:"+sessionID)
		// On any inbound payload from this peer, fan out to the rest of the
		// RTC room so offers/answers/ICE candidates reach the other side.
		go func() {
			ctx := r.Context()
			for {
				_, data, err := s.conn.Read(ctx)
				if err != nil {
					return
				}
				_ = h.bus.Publish(ctx, "rtc:"+sessionID, rb.Envelope{
					Topic:   "rtc.signal",
					Payload: data,
				})
			}
		}()
		s.run(r.Context(), h.log)
	})
}

func (h *Hub) register(s *Session) {
	h.mu.Lock()
	h.sessions[s.ID] = s
	h.mu.Unlock()
}

func (h *Hub) unregister(s *Session) {
	h.mu.Lock()
	delete(h.sessions, s.ID)
	h.mu.Unlock()
	s.close()
}

func (h *Hub) shutdown() {
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, s := range h.sessions {
		s.close()
	}
}

func (s *Session) join(bus *rb.Bus, room string) {
	if _, ok := s.rooms[room]; ok {
		return
	}
	unsubscribe := bus.Subscribe(room, s.send)
	s.rooms[room] = unsubscribe
}

func (s *Session) close() {
	s.closeOnce.Do(func() {
		for _, cancel := range s.rooms {
			cancel()
		}
		_ = s.conn.Close(websocket.StatusNormalClosure, "")
		close(s.send)
	})
}

func (s *Session) run(ctx context.Context, log *zap.Logger) {
	pingCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	go func() {
		t := time.NewTicker(20 * time.Second)
		defer t.Stop()
		for {
			select {
			case <-pingCtx.Done():
				return
			case <-t.C:
				if err := s.conn.Ping(pingCtx); err != nil {
					return
				}
			}
		}
	}()
	for env := range s.send {
		buf, err := json.Marshal(env)
		if err != nil {
			continue
		}
		writeCtx, c := context.WithTimeout(ctx, 5*time.Second)
		err = s.conn.Write(writeCtx, websocket.MessageText, buf)
		c()
		if err != nil {
			log.Debug("ws write", zap.String("session", s.ID), zap.Error(err))
			return
		}
	}
}
