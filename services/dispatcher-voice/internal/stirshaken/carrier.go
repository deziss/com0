package stirshaken

// Carrier integration — TransNexus + NeuStar.
//
// Plan §11 names both as candidate STIR/SHAKEN service providers. The
// attestation PASSporT we build in attestation.go gets handed off to
// the carrier in one of two ways:
//
//   • TransNexus: HTTPS POST the signed Identity header to their
//     ClearIP signing service; ClearIP attaches it to the outbound
//     SIP INVITE on our behalf. We don't run our own SIP edge.
//
//   • NeuStar Trusted Call Solutions: similar — POST the JWS to their
//     /v1/stir endpoint and they handle the carrier hand-off.
//
// Both surfaces speak HTTP+JSON; the differences are auth (TransNexus
// uses API key + HMAC; NeuStar uses OAuth2 client-credentials) and
// the request body shape. We model them behind a tiny interface so the
// voice dispatcher routes by configured ``carrier_provider``.

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"time"
)

// CarrierClient hands a signed PASSporT off to the carrier's
// STIR/SHAKEN signing service. Implementations don't need to know how
// the JWS was built — only that they pass it through.
type CarrierClient interface {
	Name() string
	SignCall(ctx context.Context, req *CarrierSignRequest) (*CarrierSignResponse, error)
}

// CarrierSignRequest is the union of fields TransNexus + NeuStar care
// about. Each adapter picks the subset it needs.
type CarrierSignRequest struct {
	OrigTN       string   // E.164 caller
	DestTNs      []string // E.164 callees (multi-party calls)
	Attestation  string   // "A" | "B" | "C"
	OrigID       string   // uuid for replay
	IdentityJWS  string   // already-signed PASSporT (attestation.go output)
}

type CarrierSignResponse struct {
	IdentityHeader string // ready to drop onto the SIP Identity: header
	ProviderID     string // carrier's own correlation id
}

// ---------- TransNexus ClearIP -------------------------------------------

type TransNexusClient struct {
	endpoint string
	apiKey   string
	hmacKey  []byte
	http     *http.Client
}

func NewTransNexus(endpoint, apiKey, hmacKey string) *TransNexusClient {
	return &TransNexusClient{
		endpoint: endpoint,
		apiKey:   apiKey,
		hmacKey:  []byte(hmacKey),
		http:     &http.Client{Timeout: 15 * time.Second},
	}
}

func (c *TransNexusClient) Name() string { return "transnexus" }

func (c *TransNexusClient) SignCall(ctx context.Context, req *CarrierSignRequest) (*CarrierSignResponse, error) {
	body := map[string]any{
		"orig":         map[string]string{"tn": req.OrigTN},
		"dest":         map[string]any{"tn": req.DestTNs},
		"attest":       req.Attestation,
		"origid":       req.OrigID,
		"identity":     req.IdentityJWS,
		"timestamp":    time.Now().UTC().Unix(),
	}
	payload, _ := json.Marshal(body)

	// TransNexus auth: API key in header + HMAC-SHA256 of the body
	// keyed by the per-tenant shared secret. Replay-protected by the
	// timestamp claim above.
	mac := hmac.New(sha256.New, c.hmacKey)
	mac.Write(payload)
	signature := hex.EncodeToString(mac.Sum(nil))

	r, err := http.NewRequestWithContext(ctx, http.MethodPost, c.endpoint, bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	r.Header.Set("X-API-Key", c.apiKey)
	r.Header.Set("X-Signature", signature)
	r.Header.Set("Content-Type", "application/json")

	resp, err := c.http.Do(r)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 500 || resp.StatusCode == http.StatusTooManyRequests {
		return nil, fmt.Errorf("transnexus transient (%d): %s", resp.StatusCode, raw)
	}
	if resp.StatusCode >= 400 {
		return nil, fmt.Errorf("transnexus permanent (%d): %s", resp.StatusCode, raw)
	}
	var parsed struct {
		Identity string `json:"identity_header"`
		CallID   string `json:"call_id"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return nil, fmt.Errorf("transnexus unparseable: %w", err)
	}
	return &CarrierSignResponse{
		IdentityHeader: parsed.Identity,
		ProviderID:     parsed.CallID,
	}, nil
}

// ---------- NeuStar Trusted Call Solutions -------------------------------

type NeuStarClient struct {
	endpoint     string
	clientID     string
	clientSecret string
	tokenURL     string
	cachedToken  string
	tokenExpiry  time.Time
	http         *http.Client
}

func NewNeuStar(endpoint, tokenURL, clientID, clientSecret string) *NeuStarClient {
	return &NeuStarClient{
		endpoint:     endpoint,
		clientID:     clientID,
		clientSecret: clientSecret,
		tokenURL:     tokenURL,
		http:         &http.Client{Timeout: 15 * time.Second},
	}
}

func (c *NeuStarClient) Name() string { return "neustar" }

func (c *NeuStarClient) SignCall(ctx context.Context, req *CarrierSignRequest) (*CarrierSignResponse, error) {
	token, err := c.token(ctx)
	if err != nil {
		return nil, err
	}
	body := map[string]any{
		"originating": map[string]string{"tn": req.OrigTN},
		"destination": map[string]any{"tn": req.DestTNs},
		"attestation": req.Attestation,
		"orig_id":     req.OrigID,
		"passport":    req.IdentityJWS,
	}
	payload, _ := json.Marshal(body)

	r, err := http.NewRequestWithContext(ctx, http.MethodPost, c.endpoint+"/v1/stir", bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	r.Header.Set("Authorization", "Bearer "+token)
	r.Header.Set("Content-Type", "application/json")

	resp, err := c.http.Do(r)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 500 {
		return nil, fmt.Errorf("neustar transient (%d): %s", resp.StatusCode, raw)
	}
	if resp.StatusCode >= 400 {
		return nil, fmt.Errorf("neustar permanent (%d): %s", resp.StatusCode, raw)
	}
	var parsed struct {
		IdentityHeader string `json:"identity"`
		TrackingID     string `json:"tracking_id"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return nil, fmt.Errorf("neustar unparseable: %w", err)
	}
	return &CarrierSignResponse{
		IdentityHeader: parsed.IdentityHeader,
		ProviderID:     parsed.TrackingID,
	}, nil
}

func (c *NeuStarClient) token(ctx context.Context) (string, error) {
	if c.cachedToken != "" && time.Now().Before(c.tokenExpiry.Add(-30*time.Second)) {
		return c.cachedToken, nil
	}
	form := fmt.Sprintf(
		"grant_type=client_credentials&client_id=%s&client_secret=%s",
		c.clientID, c.clientSecret,
	)
	r, err := http.NewRequestWithContext(ctx, http.MethodPost, c.tokenURL, bytes.NewReader([]byte(form)))
	if err != nil {
		return "", err
	}
	r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	resp, err := c.http.Do(r)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 400 {
		raw, _ := io.ReadAll(resp.Body)
		return "", fmt.Errorf("neustar token (%d): %s", resp.StatusCode, raw)
	}
	var parsed struct {
		AccessToken string `json:"access_token"`
		ExpiresIn   int    `json:"expires_in"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&parsed); err != nil {
		return "", err
	}
	if parsed.AccessToken == "" {
		return "", errors.New("neustar token response missing access_token")
	}
	c.cachedToken = parsed.AccessToken
	c.tokenExpiry = time.Now().Add(time.Duration(parsed.ExpiresIn) * time.Second)
	return c.cachedToken, nil
}

// nullCarrierClient — for builds where no carrier integration is wired,
// returns the original JWS unchanged so the call still goes out (without
// carrier attestation).
type nullCarrierClient struct{}

func (nullCarrierClient) Name() string { return "noop" }
func (nullCarrierClient) SignCall(_ context.Context, req *CarrierSignRequest) (*CarrierSignResponse, error) {
	return &CarrierSignResponse{IdentityHeader: req.IdentityJWS}, nil
}

// NoCarrier returns a no-op client used when STIR_SHAKEN_CARRIER is unset.
func NoCarrier() CarrierClient { return nullCarrierClient{} }

// FormatRetryAfter — pull a non-zero Retry-After value off a carrier
// response when present, used by the dispatcher's backoff loop.
func FormatRetryAfter(h http.Header) time.Duration {
	v := h.Get("Retry-After")
	if v == "" {
		return 0
	}
	n, err := strconv.Atoi(v)
	if err != nil {
		return 0
	}
	return time.Duration(n) * time.Second
}
