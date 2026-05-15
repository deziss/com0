package webhooks

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"testing"
	"time"
)

func sign(secret, body string, ts int64) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(fmt.Sprintf("%d.", ts)))
	mac.Write([]byte(body))
	return fmt.Sprintf("t=%d,v1=%s", ts, hex.EncodeToString(mac.Sum(nil)))
}

func TestVerify_Valid(t *testing.T) {
	body := `{"id":"evt_1","topic":"message.delivered","occurredAt":"2026-05-03T00:00:00Z","data":{}}`
	now := time.Now().Unix()
	ev, err := Verify("whsec_test", sign("whsec_test", body, now), []byte(body), 0)
	if err != nil {
		t.Fatalf("expected ok, got %v", err)
	}
	if ev.ID != "evt_1" {
		t.Fatalf("expected evt_1, got %q", ev.ID)
	}
}

func TestVerify_Tampered(t *testing.T) {
	body := `{"id":"evt_1","topic":"message.delivered","occurredAt":"2026-05-03T00:00:00Z","data":{}}`
	now := time.Now().Unix()
	sig := sign("whsec_test", body, now)
	if _, err := Verify("whsec_test", sig, []byte(body+" "), 0); err == nil {
		t.Fatal("expected mismatch error")
	}
}

func TestVerify_Stale(t *testing.T) {
	body := `{"id":"evt_1"}`
	old := time.Now().Add(-1 * time.Hour).Unix()
	sig := sign("whsec_test", body, old)
	if _, err := Verify("whsec_test", sig, []byte(body), 0); err == nil {
		t.Fatal("expected stale error")
	}
}

func TestVerify_BadSecret(t *testing.T) {
	body := `{"id":"evt_1"}`
	now := time.Now().Unix()
	sig := sign("other", body, now)
	if _, err := Verify("whsec_test", sig, []byte(body), 0); err == nil {
		t.Fatal("expected mismatch error")
	}
}
