package adapter

// SIP backend — Asterisk or FreeSWITCH self-host.
//
// For self-hosted deployments we can't call a hosted Voice REST API; we
// have to originate the call against an on-prem SIP server. This adapter
// supports two control surfaces, picked at construction time:
//
//   • **Asterisk ARI** (REST + WebSocket) — POST /channels with the
//     dial endpoint and an app id; the app id maps to the dialplan
//     Stasis() entrypoint that hands control back to inbound-receiver.
//   • **FreeSWITCH ESL** (event socket library, port 8021) — issue
//     ``originate`` via the API command channel; the dialstring routes
//     into the dialplan extension that fetches our flow URL.
//
// Both surfaces are line-oriented over plain TCP/HTTP — we shell out to
// the bare protocol so the binary doesn't pick up a heavy SIP/B2BUA dep
// for what is basically two RPC calls.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

// SIPBackend selects which control surface this instance talks to.
type SIPBackend string

const (
	BackendAsterisk   SIPBackend = "asterisk"
	BackendFreeSWITCH SIPBackend = "freeswitch"
)

type SIPAdapter struct {
	backend   SIPBackend
	baseURL   string // ARI base, e.g. http://asterisk:8088/ari
	user      string
	password  string
	stasisApp string // Asterisk only — dialplan entrypoint name
	context   string // FreeSWITCH only — dialplan context, defaults to "default"
	http      *http.Client
}

func NewAsterisk(baseURL, user, pass, stasisApp string) *SIPAdapter {
	return &SIPAdapter{
		backend:   BackendAsterisk,
		baseURL:   strings.TrimRight(baseURL, "/"),
		user:      user, password: pass,
		stasisApp: stasisApp,
		http:      &http.Client{Timeout: 30 * time.Second},
	}
}

func NewFreeSWITCH(baseURL, user, pass, dialplanContext string) *SIPAdapter {
	if dialplanContext == "" {
		dialplanContext = "default"
	}
	return &SIPAdapter{
		backend:   BackendFreeSWITCH,
		baseURL:   strings.TrimRight(baseURL, "/"),
		user:      user, password: pass,
		context:   dialplanContext,
		http:      &http.Client{Timeout: 30 * time.Second},
	}
}

func (a *SIPAdapter) Name() string {
	if a.backend == BackendFreeSWITCH {
		return "freeswitch_voice"
	}
	return "asterisk_voice"
}

func (a *SIPAdapter) PlaceCall(ctx context.Context, c *VoiceCall) (*SendResult, error) {
	if c.FlowURL == "" {
		return nil, fmt.Errorf("%w: flow URL required", ErrPermanent)
	}
	switch a.backend {
	case BackendAsterisk:
		return a.placeAsterisk(ctx, c)
	case BackendFreeSWITCH:
		return a.placeFreeSWITCH(ctx, c)
	default:
		return nil, fmt.Errorf("%w: unknown SIP backend %q", ErrPermanent, a.backend)
	}
}

func (a *SIPAdapter) IsTransient(err error) bool {
	return err != nil && !errors.Is(err, ErrPermanent)
}

// ---------------- Asterisk ARI -----------------------------------------

func (a *SIPAdapter) placeAsterisk(ctx context.Context, c *VoiceCall) (*SendResult, error) {
	// Endpoint format: PJSIP/<extension>@<trunk> — operator pre-configures
	// the trunk on the Asterisk side; we just pass through.
	body := map[string]any{
		"endpoint":      fmt.Sprintf("PJSIP/%s@trunk", c.To),
		"callerId":      c.From,
		"app":           a.stasisApp,
		"appArgs":       fmt.Sprintf("flow=%s,mid=%s", c.FlowURL, c.MessageID),
		"timeout":       60,
	}
	payload, _ := json.Marshal(body)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost,
		a.baseURL+"/channels", bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	req.SetBasicAuth(a.user, a.password)
	req.Header.Set("Content-Type", "application/json")

	resp, err := a.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)

	if resp.StatusCode >= 500 {
		return nil, fmt.Errorf("asterisk transient (%d): %s", resp.StatusCode, raw)
	}
	if resp.StatusCode >= 400 {
		return nil, fmt.Errorf("%w: asterisk rejected (%d): %s", ErrPermanent, resp.StatusCode, raw)
	}

	var parsed struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(raw, &parsed)
	return &SendResult{ProviderCallID: parsed.ID, StatusCode: resp.StatusCode}, nil
}

// ---------------- FreeSWITCH ESL (via HTTP API gateway) -----------------

func (a *SIPAdapter) placeFreeSWITCH(ctx context.Context, c *VoiceCall) (*SendResult, error) {
	// FreeSWITCH has two control surfaces: the bare ESL socket on port
	// 8021 and the optional HTTP "mod_xml_curl"/"mod_event_socket_over_http"
	// gateway. We use the HTTP one because we already speak HTTP and
	// don't want to ship a TCP framing implementation in this adapter.
	dialString := fmt.Sprintf(
		"{origination_caller_id_number=%s,com0_flow=%s,com0_mid=%s}sofia/gateway/com0_trunk/%s",
		c.From, c.FlowURL, c.MessageID, c.To,
	)
	command := fmt.Sprintf("originate %s &socket(127.0.0.1:8084 async full)", dialString)

	form := strings.NewReader("cmd=api&arg=" + (command))
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, a.baseURL+"/webapi", form)
	if err != nil {
		return nil, err
	}
	req.SetBasicAuth(a.user, a.password)
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")

	resp, err := a.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	body := string(raw)

	if resp.StatusCode >= 500 {
		return nil, fmt.Errorf("freeswitch transient (%d): %s", resp.StatusCode, body)
	}
	if resp.StatusCode >= 400 || !strings.HasPrefix(body, "+OK") {
		return nil, fmt.Errorf("%w: freeswitch rejected: %s", ErrPermanent, body)
	}
	// "+OK <uuid>\n" — pluck the uuid.
	uuid := strings.TrimSpace(strings.TrimPrefix(body, "+OK"))
	return &SendResult{ProviderCallID: uuid, StatusCode: resp.StatusCode}, nil
}
