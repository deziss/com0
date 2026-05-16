// TCR (The Campaign Registry) client.
//
// TCR is the US 10DLC central authority — every A2P-sending brand and
// every messaging campaign that uses long codes has to be registered.
// Failure to register doesn't just throttle deliverability, it
// hard-blocks carriers from delivering. This client handles the three
// endpoints the lifecycle needs:
//
//   POST /v2/brand               — submit a brand for vetting
//   GET  /v2/brand/{id}          — poll brand status
//   POST /v2/campaign            — submit a campaign for vetting
//   GET  /v2/campaign/{id}       — poll campaign status
//
// Auth is HTTP Basic — TCR issues a CSP API user + secret pair to each
// platform tenant on signup. Sandbox + prod use the same code path,
// only the base URL changes.

package tcr

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"time"
)

type Client struct {
	apiBase string
	apiKey  string
	http    *http.Client
}

func New(apiBase, apiKey string) *Client {
	return &Client{
		apiBase: apiBase,
		apiKey:  apiKey,
		http:    &http.Client{Timeout: 20 * time.Second},
	}
}

// ---------- Brand -------------------------------------------------------

type BrandSubmission struct {
	DisplayName string `json:"displayName"`
	LegalName   string `json:"legalName"`
	EIN         string `json:"ein"`
	Country     string `json:"country"`
	Vertical    string `json:"vertical"`
	Website     string `json:"website"`
	Email       string `json:"email"`
	Phone       string `json:"phone"`
}

type BrandResponse struct {
	BrandID         string `json:"brandId"`
	Status          string `json:"identityStatus"` // SELF_DECLARED|UNVERIFIED|VERIFIED|VETTED_VERIFIED
	RejectionReason string `json:"reason,omitempty"`
}

func (c *Client) SubmitBrand(ctx context.Context, b BrandSubmission) (*BrandResponse, error) {
	if c.apiKey == "" {
		// Dev fallback — return a synthetic accepted record so the rest
		// of the lifecycle works without a real TCR account.
		return &BrandResponse{BrandID: "DEV_BRAND_" + b.EIN, Status: "SELF_DECLARED"}, nil
	}
	return submit[BrandSubmission, BrandResponse](ctx, c, http.MethodPost, "/v2/brand", b)
}

func (c *Client) GetBrand(ctx context.Context, brandID string) (*BrandResponse, error) {
	if c.apiKey == "" || isDevBrand(brandID) {
		return &BrandResponse{BrandID: brandID, Status: "VERIFIED"}, nil
	}
	return submit[any, BrandResponse](ctx, c, http.MethodGet, "/v2/brand/"+brandID, nil)
}

// ---------- Campaign ----------------------------------------------------

type CampaignSubmission struct {
	BrandID        string   `json:"brandId"`
	UseCase        string   `json:"usecase"`
	Description    string   `json:"description"`
	SampleMessages []string `json:"sample1"` // TCR takes sample1..sample5; we collapse
	OptInWorkflow  string   `json:"messageFlow"`
	HelpMessage    string   `json:"helpMessage"`
	OptOutKeywords []string `json:"optoutKeywords"`
}

type CampaignResponse struct {
	CampaignID      string `json:"campaignId"`
	Status          string `json:"status"` // PENDING|APPROVED|REJECTED|PAUSED
	RejectionReason string `json:"reason,omitempty"`
}

func (c *Client) SubmitCampaign(ctx context.Context, cmp CampaignSubmission) (*CampaignResponse, error) {
	if c.apiKey == "" {
		return &CampaignResponse{CampaignID: "DEV_CMP_" + cmp.BrandID, Status: "PENDING"}, nil
	}
	return submit[CampaignSubmission, CampaignResponse](ctx, c, http.MethodPost, "/v2/campaign", cmp)
}

func (c *Client) GetCampaign(ctx context.Context, campaignID string) (*CampaignResponse, error) {
	if c.apiKey == "" || isDevCampaign(campaignID) {
		return &CampaignResponse{CampaignID: campaignID, Status: "APPROVED"}, nil
	}
	return submit[any, CampaignResponse](ctx, c, http.MethodGet, "/v2/campaign/"+campaignID, nil)
}

// ---------- shared HTTP -------------------------------------------------

func submit[Req any, Resp any](ctx context.Context, c *Client, method, path string, body Req) (*Resp, error) {
	var reader io.Reader
	if method != http.MethodGet {
		raw, err := json.Marshal(body)
		if err != nil {
			return nil, err
		}
		reader = bytes.NewReader(raw)
	}
	req, _ := http.NewRequestWithContext(ctx, method, c.apiBase+path, reader)
	req.Header.Set("Authorization", "Bearer "+c.apiKey)
	req.Header.Set("Content-Type", "application/json")
	res, err := c.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	raw, _ := io.ReadAll(res.Body)
	if res.StatusCode >= 400 {
		return nil, fmt.Errorf("tcr %s: %s", res.Status, string(raw))
	}
	var resp Resp
	if err := json.Unmarshal(raw, &resp); err != nil {
		return nil, errors.New("tcr returned unparsable body: " + err.Error())
	}
	return &resp, nil
}

func isDevBrand(id string) bool    { return len(id) > 9 && id[:10] == "DEV_BRAND_" }
func isDevCampaign(id string) bool { return len(id) > 7 && id[:8] == "DEV_CMP_" }
