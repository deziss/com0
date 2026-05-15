package verify

import (
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"errors"
)

// LINE signs the request body with HMAC-SHA256 using the channel secret. The
// signature is base64-encoded and sent in the `x-line-signature` header.
func LINE(rawBody []byte, header, channelSecret string) error {
	if header == "" {
		return errors.New("missing x-line-signature")
	}
	mac := hmac.New(sha256.New, []byte(channelSecret))
	mac.Write(rawBody)
	expected := base64.StdEncoding.EncodeToString(mac.Sum(nil))
	if subtle.ConstantTimeCompare([]byte(expected), []byte(header)) != 1 {
		return errors.New("line signature mismatch")
	}
	return nil
}
