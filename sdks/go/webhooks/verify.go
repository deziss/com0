// Package webhooks verifies signed webhook payloads sent by Com0.
//
// Com0 signs every webhook with HMAC-SHA256 over `<unix-ts>.<raw-body>` keyed
// by the webhook's signing secret. The signature is sent in `X-Com0-Signature`
// formatted as `t=<ts>,v1=<hex>`. A 5-minute tolerance window prevents
// replay. Use the raw bytes — re-marshalling the JSON breaks the signature.
//
//	import "github.com/com0/com0-go/webhooks"
//
//	http.Handle("/webhooks/com0", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
//	    body, _ := io.ReadAll(r.Body)
//	    event, err := webhooks.Verify(secret, r.Header.Get("X-Com0-Signature"), body, 0)
//	    if err != nil { w.WriteHeader(http.StatusUnauthorized); return }
//	    // event.Topic, event.Data, ...
//	    w.WriteHeader(http.StatusNoContent)
//	}))
package webhooks

import (
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"
)

const defaultTolerance = 5 * time.Minute

// Event is the canonical webhook payload envelope.
type Event struct {
	ID         string          `json:"id"`
	Topic      string          `json:"topic"`
	OccurredAt time.Time       `json:"occurredAt"`
	Data       json.RawMessage `json:"data"`
}

// VerifyError is returned for any failure in the verification path.
type VerifyError struct{ Reason string }

func (e *VerifyError) Error() string { return "webhook verify: " + e.Reason }

// Verify checks the signature header against `body` and returns the parsed
// Event on success. Pass tolerance=0 to use the 5-minute default.
func Verify(secret, signatureHeader string, body []byte, tolerance time.Duration) (*Event, error) {
	if tolerance == 0 {
		tolerance = defaultTolerance
	}
	parts := map[string]string{}
	for _, kv := range strings.Split(signatureHeader, ",") {
		k, v, ok := strings.Cut(kv, "=")
		if ok {
			parts[strings.TrimSpace(k)] = strings.TrimSpace(v)
		}
	}
	tsStr := parts["t"]
	v1 := parts["v1"]
	if tsStr == "" || v1 == "" {
		return nil, &VerifyError{Reason: "missing t or v1"}
	}
	ts, err := strconv.ParseInt(tsStr, 10, 64)
	if err != nil {
		return nil, &VerifyError{Reason: "timestamp not numeric"}
	}
	now := time.Now().Unix()
	if abs64(now-ts) > int64(tolerance.Seconds()) {
		return nil, &VerifyError{Reason: "timestamp outside tolerance"}
	}

	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(fmt.Sprintf("%d.", ts)))
	mac.Write(body)
	expected := hex.EncodeToString(mac.Sum(nil))

	a := []byte(expected)
	b := []byte(v1)
	if len(a) != len(b) || subtle.ConstantTimeCompare(a, b) != 1 {
		return nil, &VerifyError{Reason: "signature mismatch"}
	}

	var ev Event
	if err := json.Unmarshal(body, &ev); err != nil {
		return nil, &VerifyError{Reason: "payload not valid JSON"}
	}
	return &ev, nil
}

// IsVerifyError is a typed-error helper for callers using errors.As.
func IsVerifyError(err error) bool {
	var ve *VerifyError
	return errors.As(err, &ve)
}

func abs64(x int64) int64 {
	if x < 0 {
		return -x
	}
	return x
}
