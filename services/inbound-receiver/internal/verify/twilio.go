// Package verify holds per-provider HMAC / signature verifiers.
//
// Each function takes the raw HTTP request + provider secret and returns nil
// on a valid signature. Handlers must call these before trusting payload.
package verify

import (
	"crypto/hmac"
	"crypto/sha1"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"net/http"
	"net/url"
	"sort"
	"strings"
)

// Twilio signs `X-Twilio-Signature` with HMAC-SHA1 over
//
//	full URL + sorted concatenation of POST form key+value pairs
//
// using the account auth token as the key.
//
// https://www.twilio.com/docs/usage/webhooks/webhooks-security
func Twilio(r *http.Request, authToken string) error {
	if err := r.ParseForm(); err != nil {
		return err
	}
	provided := r.Header.Get("X-Twilio-Signature")
	if provided == "" {
		return errors.New("missing X-Twilio-Signature")
	}
	canonical := canonicalTwilioURL(r) + concatSortedForm(r.PostForm)
	mac := hmac.New(sha1.New, []byte(authToken))
	mac.Write([]byte(canonical))
	expected := base64.StdEncoding.EncodeToString(mac.Sum(nil))
	if subtle.ConstantTimeCompare([]byte(expected), []byte(provided)) != 1 {
		return errors.New("twilio signature mismatch")
	}
	return nil
}

func canonicalTwilioURL(r *http.Request) string {
	scheme := "https"
	if fwd := r.Header.Get("X-Forwarded-Proto"); fwd != "" {
		scheme = fwd
	}
	host := r.Host
	if fwd := r.Header.Get("X-Forwarded-Host"); fwd != "" {
		host = fwd
	}
	return scheme + "://" + host + r.URL.RequestURI()
}

func concatSortedForm(form url.Values) string {
	keys := make([]string, 0, len(form))
	for k := range form {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var sb strings.Builder
	for _, k := range keys {
		sb.WriteString(k)
		for _, v := range form[k] {
			sb.WriteString(v)
		}
	}
	return sb.String()
}
