// HTTP surface.
//
// Three endpoints:
//
//   POST /v1/threads/attach     — direct attachment (used by services
//                                  that don't go through RabbitMQ, e.g.
//                                  the in-app chat realtime hub).
//   POST /v1/idempotency/lookup — the API gateway calls this before
//                                  enqueuing a send. Returns 200 + cached
//                                  body, 404 if miss, 409 on hash mismatch.
//   POST /v1/idempotency/put    — the API gateway calls this after the
//                                  send completes.
//   GET  /healthz               — liveness.

package httpapi

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"time"

	"go.uber.org/zap"

	"github.com/com0/com0/services/conversation/internal/dedup"
	"github.com/com0/com0/services/conversation/internal/store"
	"github.com/com0/com0/services/conversation/internal/threader"
)

type API struct {
	thread *threader.Threader
	dedup  *dedup.Dedup
	store  *store.Store
	log    *zap.Logger
}

func New(t *threader.Threader, d *dedup.Dedup, s *store.Store, log *zap.Logger) *API {
	return &API{thread: t, dedup: d, store: s, log: log}
}

func (a *API) Router() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", a.health)
	mux.HandleFunc("/v1/threads/attach", a.attach)
	mux.HandleFunc("/v1/idempotency/lookup", a.idemLookup)
	mux.HandleFunc("/v1/idempotency/put", a.idemPut)
	return mux
}

func (a *API) health(w http.ResponseWriter, _ *http.Request) {
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write([]byte(`{"ok":true}`))
}

func (a *API) attach(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var evt threader.MessageEvent
	if err := json.NewDecoder(r.Body).Decode(&evt); err != nil {
		http.Error(w, "invalid json", http.StatusBadRequest)
		return
	}
	convID, created, err := a.thread.OnMessage(r.Context(), evt)
	if err != nil {
		a.log.Warn("attach failed", zap.Error(err))
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"conversationId": convID.String(),
		"created":        created,
	})
}

type idemLookupReq struct {
	TenantID    string `json:"tenantId"`
	Key         string `json:"key"`
	RequestBody string `json:"requestBody"` // raw body; we hash it
}

func (a *API) idemLookup(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var req idemLookupReq
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "invalid json", http.StatusBadRequest)
		return
	}
	hash := fingerprint(req.RequestBody)
	body, status, err := a.dedup.LookupIdempotency(r.Context(), req.TenantID, req.Key, hash)
	if errors.Is(err, dedup.ErrIdempotencyMiss) {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	if errors.Is(err, dedup.ErrIdempotencyConflict) {
		http.Error(w, "idempotency key reused with a different request body", http.StatusConflict)
		return
	}
	if err != nil {
		a.log.Warn("idempotency lookup failed", zap.Error(err))
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"status": status,
		"body":   string(body),
	})
}

type idemPutReq struct {
	TenantID    string `json:"tenantId"`
	Key         string `json:"key"`
	RequestBody string `json:"requestBody"`
	Status      int    `json:"status"`
	ResponseBody string `json:"responseBody"`
	TTLSeconds  int    `json:"ttlSeconds"`
}

func (a *API) idemPut(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	body, err := io.ReadAll(r.Body)
	if err != nil {
		http.Error(w, "read failed", http.StatusBadRequest)
		return
	}
	var req idemPutReq
	if err := json.Unmarshal(body, &req); err != nil {
		http.Error(w, "invalid json", http.StatusBadRequest)
		return
	}
	ttl := time.Duration(req.TTLSeconds) * time.Second
	if ttl <= 0 {
		ttl = 24 * time.Hour
	}
	hash := fingerprint(req.RequestBody)
	if err := a.dedup.PutIdempotency(r.Context(), req.TenantID, req.Key, hash, req.Status, []byte(req.ResponseBody), ttl); err != nil {
		a.log.Warn("idempotency put failed", zap.Error(err))
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

func fingerprint(body string) string {
	h := sha256.Sum256([]byte(body))
	return hex.EncodeToString(h[:])
}
