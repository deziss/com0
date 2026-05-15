package verify

import (
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"strings"
)

// Meta (WhatsApp Cloud API + Messenger + Instagram) signs the raw request
// body with HMAC-SHA256 keyed by the App Secret. The signature is sent in
// the `X-Hub-Signature-256` header as `sha256=<hex>`.
func MetaSignature(rawBody []byte, header, appSecret string) error {
	if !strings.HasPrefix(header, "sha256=") {
		return errors.New("missing or malformed X-Hub-Signature-256")
	}
	provided := strings.TrimPrefix(header, "sha256=")
	mac := hmac.New(sha256.New, []byte(appSecret))
	mac.Write(rawBody)
	expected := hex.EncodeToString(mac.Sum(nil))
	if subtle.ConstantTimeCompare([]byte(expected), []byte(provided)) != 1 {
		return errors.New("meta signature mismatch")
	}
	return nil
}
