// Package sign produces the X-Com0-Signature header value.
//
// Format:  t=<unix-seconds>,v1=<hex-hmac-sha256( "<t>.<body>" )>
//
// This matches the verifier shipped in @com0/sdk/webhooks (see
// sdks/node/src/webhooks.ts) — keep them in lockstep.
package sign

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"time"
)

func Sign(secret string, body []byte, now time.Time) string {
	ts := now.Unix()
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(fmt.Sprintf("%d.", ts)))
	mac.Write(body)
	return fmt.Sprintf("t=%d,v1=%s", ts, hex.EncodeToString(mac.Sum(nil)))
}
