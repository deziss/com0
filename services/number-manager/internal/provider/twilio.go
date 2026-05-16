// Twilio implementation.
//
// Hits the Twilio REST API directly with HTTP basic auth — we don't pull
// in the official SDK because we only need four endpoints and the SDK
// drags ~80 Go files into the binary. Production wraps every call in
// the shared `internal/otel` tracer (added by the lifecycle layer, not
// the adapter, so retries inherit the span).

package provider

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

type Twilio struct {
	accountSid string
	authToken  string
	http       *http.Client
	apiBase    string
}

func NewTwilio(accountSid, authToken string) *Twilio {
	return &Twilio{
		accountSid: accountSid,
		authToken:  authToken,
		http:       &http.Client{Timeout: 15 * time.Second},
		apiBase:    "https://api.twilio.com",
	}
}

func (t *Twilio) Name() string { return "twilio" }

func (t *Twilio) Search(ctx context.Context, q SearchQuery) ([]AvailableNumber, error) {
	if q.CountryCode == "" {
		return nil, errors.New("countryCode is required")
	}
	v := url.Values{}
	if q.AreaCode != "" {
		v.Set("AreaCode", q.AreaCode)
	}
	if q.Contains != "" {
		v.Set("Contains", q.Contains)
	}
	limit := q.Limit
	if limit <= 0 || limit > 30 {
		limit = 20
	}
	v.Set("PageSize", fmt.Sprintf("%d", limit))

	u := fmt.Sprintf("%s/2010-04-01/Accounts/%s/AvailablePhoneNumbers/%s/Local.json?%s",
		t.apiBase, t.accountSid, q.CountryCode, v.Encode())
	body, err := t.get(ctx, u)
	if err != nil {
		return nil, err
	}
	var doc struct {
		AvailablePhoneNumbers []struct {
			PhoneNumber  string `json:"phone_number"`
			IsoCountry   string `json:"iso_country"`
			Capabilities map[string]bool
		} `json:"available_phone_numbers"`
	}
	if err := json.Unmarshal(body, &doc); err != nil {
		return nil, err
	}
	out := make([]AvailableNumber, 0, len(doc.AvailablePhoneNumbers))
	for _, p := range doc.AvailablePhoneNumbers {
		caps := []Capability{}
		if p.Capabilities["SMS"] {
			caps = append(caps, CapSMS)
		}
		if p.Capabilities["MMS"] {
			caps = append(caps, CapMMS)
		}
		if p.Capabilities["voice"] {
			caps = append(caps, CapVoice)
		}
		out = append(out, AvailableNumber{
			Address:      p.PhoneNumber,
			CountryCode:  p.IsoCountry,
			Capabilities: caps,
			PriceMicros:  1_000_000, // Twilio doesn't surface unit price on search
			ProviderRef:  p.PhoneNumber,
		})
	}
	return out, nil
}

func (t *Twilio) Purchase(ctx context.Context, address, providerRef string) (*PurchaseResult, error) {
	if address == "" {
		address = providerRef
	}
	u := fmt.Sprintf("%s/2010-04-01/Accounts/%s/IncomingPhoneNumbers.json",
		t.apiBase, t.accountSid)
	form := url.Values{}
	form.Set("PhoneNumber", address)
	body, err := t.post(ctx, u, form)
	if err != nil {
		return nil, err
	}
	var doc struct {
		Sid         string `json:"sid"`
		PhoneNumber string `json:"phone_number"`
	}
	if err := json.Unmarshal(body, &doc); err != nil {
		return nil, err
	}
	return &PurchaseResult{
		Address: doc.PhoneNumber, ProviderID: doc.Sid,
		CountryCode: countryFromE164(doc.PhoneNumber),
	}, nil
}

func (t *Twilio) StartPortIn(ctx context.Context, address, loaURL, currentCarrier string) (PortStatus, error) {
	// Twilio port-in is `Hosted Numbers` + `Bulk Hosted Number Orders`.
	// Submission is multi-step; here we POST the order and surface the
	// returned state. CheckPort() polls thereafter.
	u := fmt.Sprintf("%s/HostedNumbers/HostedNumberOrders", "https://preview.twilio.com")
	form := url.Values{}
	form.Set("PhoneNumber", address)
	form.Set("Email", "ports@com0.dev") // operator-controlled in production
	form.Set("SmsCapability", "true")
	form.Set("AddressSid", "") // tenant address-sid, supplied by control-plane in production
	body, err := t.post(ctx, u, form)
	if err != nil {
		return PortStatus{State: "SUBMITTED"}, err
	}
	var doc struct {
		Sid    string `json:"sid"`
		Status string `json:"status"`
	}
	if err := json.Unmarshal(body, &doc); err == nil {
		return PortStatus{State: mapTwilioPort(doc.Status)}, nil
	}
	_ = loaURL
	_ = currentCarrier
	return PortStatus{State: "SUBMITTED"}, nil
}

func (t *Twilio) CheckPort(ctx context.Context, address string) (PortStatus, error) {
	// We'd normally hold onto the order SID; the lifecycle store stamps
	// it into config_json.port.providerOrderId.
	_ = ctx
	_ = address
	return PortStatus{State: "PENDING"}, nil
}

func (t *Twilio) Release(ctx context.Context, providerID string) error {
	u := fmt.Sprintf("%s/2010-04-01/Accounts/%s/IncomingPhoneNumbers/%s.json",
		t.apiBase, t.accountSid, providerID)
	req, _ := http.NewRequestWithContext(ctx, http.MethodDelete, u, nil)
	req.SetBasicAuth(t.accountSid, t.authToken)
	res, err := t.http.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode >= 400 {
		body, _ := io.ReadAll(res.Body)
		return fmt.Errorf("twilio release %s: %s", res.Status, string(body))
	}
	return nil
}

// ---------- internals ---------------------------------------------------

func (t *Twilio) get(ctx context.Context, u string) ([]byte, error) {
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	req.SetBasicAuth(t.accountSid, t.authToken)
	res, err := t.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(res.Body)
	if res.StatusCode >= 400 {
		return nil, fmt.Errorf("twilio %s: %s", res.Status, string(body))
	}
	return body, nil
}

func (t *Twilio) post(ctx context.Context, u string, form url.Values) ([]byte, error) {
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, u, strings.NewReader(form.Encode()))
	req.SetBasicAuth(t.accountSid, t.authToken)
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	res, err := t.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(res.Body)
	if res.StatusCode >= 400 {
		return nil, fmt.Errorf("twilio %s: %s", res.Status, string(body))
	}
	return body, nil
}

func mapTwilioPort(s string) string {
	switch strings.ToLower(s) {
	case "received", "pending-verification", "verified":
		return "PENDING"
	case "carrier-processing":
		return "APPROVED"
	case "completed":
		return "ACTIVATED"
	case "failed", "action-required":
		return "REJECTED"
	default:
		return "SUBMITTED"
	}
}

// Coarse: derive ISO country from a dial code prefix.
func countryFromE164(address string) string {
	if strings.HasPrefix(address, "+1") {
		return "US"
	}
	if strings.HasPrefix(address, "+44") {
		return "GB"
	}
	if strings.HasPrefix(address, "+91") {
		return "IN"
	}
	return ""
}
