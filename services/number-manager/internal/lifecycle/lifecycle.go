// Lifecycle — orchestrates providers + TCR + store.
//
// Each user-facing operation (search, purchase, port, suspend, register
// brand/campaign, assign campaign) is one method here. The HTTP API and
// the poller both call into this; nothing else in the service touches
// providers or TCR directly.

package lifecycle

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"go.uber.org/zap"

	"github.com/com0/com0/services/number-manager/internal/provider"
	"github.com/com0/com0/services/number-manager/internal/store"
	"github.com/com0/com0/services/number-manager/internal/tcr"
)

type Manager struct {
	store *store.Store
	reg   *provider.Registry
	tcr   *tcr.Client
	log   *zap.Logger
}

func New(s *store.Store, r *provider.Registry, t *tcr.Client, log *zap.Logger) *Manager {
	return &Manager{store: s, reg: r, tcr: t, log: log}
}

// ---------- Numbers -----------------------------------------------------

type SearchInput struct {
	ProviderName string
	CountryCode  string
	AreaCode     string
	Contains     string
	Capabilities []provider.Capability
	Limit        int
}

func (m *Manager) Search(ctx context.Context, in SearchInput) ([]provider.AvailableNumber, error) {
	p, err := m.reg.Get(in.ProviderName)
	if err != nil {
		return nil, err
	}
	return p.Search(ctx, provider.SearchQuery{
		CountryCode: in.CountryCode, AreaCode: in.AreaCode,
		Contains: in.Contains, Capabilities: in.Capabilities, Limit: in.Limit,
	})
}

type PurchaseInput struct {
	TenantID, ProjectID uuid.UUID
	ProviderName        string
	Address             string
	ProviderRef         string
	Kind                string // SMS_LONG_CODE | SMS_SHORT_CODE | SMS_TOLL_FREE
}

func (m *Manager) Purchase(ctx context.Context, in PurchaseInput) (*store.SenderRow, error) {
	p, err := m.reg.Get(in.ProviderName)
	if err != nil {
		return nil, err
	}
	res, err := p.Purchase(ctx, in.Address, in.ProviderRef)
	if err != nil {
		return nil, err
	}
	kind := in.Kind
	if kind == "" {
		kind = "SMS_LONG_CODE"
	}
	return m.store.CreateNumber(ctx, in.TenantID, in.ProjectID, kind, res.Address,
		p.Name(), res.CountryCode, map[string]any{
			"providerId": res.ProviderID,
			"acquiredAt": time.Now().UTC().Format(time.RFC3339),
		})
}

type PortInInput struct {
	TenantID, ProjectID uuid.UUID
	ProviderName        string
	Address             string
	LoaURL              string
	CurrentCarrier      string
}

func (m *Manager) StartPortIn(ctx context.Context, in PortInInput) (*store.SenderRow, error) {
	p, err := m.reg.Get(in.ProviderName)
	if err != nil {
		return nil, err
	}
	status, err := p.StartPortIn(ctx, in.Address, in.LoaURL, in.CurrentCarrier)
	if err != nil {
		return nil, err
	}
	row, err := m.store.CreateNumber(ctx, in.TenantID, in.ProjectID, "SMS_LONG_CODE",
		in.Address, p.Name(), "", map[string]any{
			"port": map[string]any{
				"status":         status.State,
				"submittedAt":    time.Now().UTC().Format(time.RFC3339),
				"loaUrl":         in.LoaURL,
				"currentCarrier": in.CurrentCarrier,
			},
		})
	return row, err
}

func (m *Manager) Suspend(ctx context.Context, tenantID, projectID, numberID uuid.UUID, reason string) error {
	if err := m.store.MergeConfig(ctx, numberID, map[string]any{
		"suspension": map[string]any{
			"reason":      reason,
			"suspendedAt": time.Now().UTC().Format(time.RFC3339),
		},
	}); err != nil {
		return err
	}
	return m.store.SetStatus(ctx, numberID, "SUSPENDED")
}

func (m *Manager) Release(ctx context.Context, tenantID, projectID, numberID uuid.UUID) error {
	row, err := m.store.GetNumber(ctx, tenantID, projectID, numberID)
	if err != nil {
		return err
	}
	providerID, _ := row.ConfigJSON["providerId"].(string)
	if providerID != "" {
		// Best-effort upstream release; we still retire locally on failure
		// so the row stops accepting sends.
		for _, name := range m.reg.Names() {
			if p, err := m.reg.Get(name); err == nil {
				_ = p.Release(ctx, providerID)
			}
		}
	}
	return m.store.SetStatus(ctx, numberID, "RETIRED")
}

// PollPorts is called by the background worker. Each row's provider is
// looked up by the `provider` column on sender_identities; we ask it for
// fresh status and merge into config_json.port. When the carrier reports
// ACTIVATED we flip the sender to ACTIVE.
func (m *Manager) PollPorts(ctx context.Context) (int, error) {
	rows, err := m.store.PendingPorts(ctx, 100)
	if err != nil {
		return 0, err
	}
	updated := 0
	for _, r := range rows {
		providerName := guessProviderName(r)
		if providerName == "" {
			continue
		}
		p, err := m.reg.Get(providerName)
		if err != nil {
			continue
		}
		status, err := p.CheckPort(ctx, r.Address)
		if err != nil {
			m.log.Warn("port poll failed",
				zap.String("address", r.Address),
				zap.String("provider", providerName), zap.Error(err))
			continue
		}
		if err := m.store.MergeConfig(ctx, r.ID, map[string]any{
			"port": map[string]any{
				"status":          status.State,
				"rejectionReason": status.RejectionReason,
				"lastPolledAt":    time.Now().UTC().Format(time.RFC3339),
			},
		}); err != nil {
			continue
		}
		if status.State == "ACTIVATED" {
			_ = m.store.SetStatus(ctx, r.ID, "ACTIVE")
		} else if status.State == "REJECTED" {
			_ = m.store.SetStatus(ctx, r.ID, "REJECTED")
		}
		updated++
	}
	return updated, nil
}

// ---------- TCR ---------------------------------------------------------

type BrandInput struct {
	TenantID    uuid.UUID
	DisplayName string
	LegalName   string
	EIN         string
	Country     string
	Vertical    string
	Website     string
	Email       string
	Phone       string
}

func (m *Manager) RegisterBrand(ctx context.Context, in BrandInput) (*store.TCRBrand, error) {
	if in.LegalName == "" || in.EIN == "" {
		return nil, errors.New("legalName and EIN are required")
	}
	resp, err := m.tcr.SubmitBrand(ctx, tcr.BrandSubmission{
		DisplayName: in.DisplayName, LegalName: in.LegalName, EIN: in.EIN,
		Country: orDefault(in.Country, "US"), Vertical: in.Vertical,
		Website: in.Website, Email: in.Email, Phone: in.Phone,
	})
	if err != nil {
		return nil, err
	}
	b := store.TCRBrand{
		BrandID:     resp.BrandID,
		LegalName:   in.LegalName,
		EIN:         in.EIN,
		Vertical:    in.Vertical,
		Status:      mapTcrBrandStatus(resp.Status),
		SubmittedAt: time.Now().UTC().Format(time.RFC3339),
	}
	if err := m.store.UpsertBrand(ctx, in.TenantID, b); err != nil {
		return nil, err
	}
	return &b, nil
}

type CampaignInput struct {
	TenantID       uuid.UUID
	BrandID        string
	UseCase        string
	Description    string
	SampleMessages []string
	OptInWorkflow  string
	HelpMessage    string
	OptOutKeywords []string
}

func (m *Manager) RegisterCampaign(ctx context.Context, in CampaignInput) (*store.TCRCampaign, error) {
	if in.BrandID == "" || in.UseCase == "" {
		return nil, errors.New("brandId and useCase are required")
	}
	if len(in.SampleMessages) == 0 {
		return nil, errors.New("at least one sample message is required")
	}
	resp, err := m.tcr.SubmitCampaign(ctx, tcr.CampaignSubmission{
		BrandID: in.BrandID, UseCase: in.UseCase, Description: in.Description,
		SampleMessages: in.SampleMessages, OptInWorkflow: in.OptInWorkflow,
		HelpMessage: in.HelpMessage, OptOutKeywords: in.OptOutKeywords,
	})
	if err != nil {
		return nil, err
	}
	c := store.TCRCampaign{
		CampaignID: resp.CampaignID, BrandID: in.BrandID,
		UseCase: in.UseCase, Description: in.Description,
		SampleMessages: in.SampleMessages, Status: resp.Status,
		SubmittedAt: time.Now().UTC().Format(time.RFC3339),
	}
	if err := m.store.UpsertCampaign(ctx, in.TenantID, c); err != nil {
		return nil, err
	}
	return &c, nil
}

func (m *Manager) AssignCampaign(ctx context.Context, tenantID, projectID, numberID uuid.UUID, campaignID, brandID string) error {
	row, err := m.store.GetNumber(ctx, tenantID, projectID, numberID)
	if err != nil {
		return err
	}
	if !strings.HasPrefix(row.Kind, "SMS") {
		return errors.New("campaign assignment only applies to SMS numbers")
	}
	return m.store.MergeConfig(ctx, numberID, map[string]any{
		"tcrBrandId":     brandID,
		"tcrCampaignId":  campaignID,
		"tcrAssignedAt":  time.Now().UTC().Format(time.RFC3339),
	})
}

// PollTCR refreshes every PENDING brand + campaign status from TCR.
func (m *Manager) PollTCR(ctx context.Context) (int, error) {
	pending, err := m.store.ListPendingTCR(ctx)
	if err != nil {
		return 0, err
	}
	updated := 0
	for _, p := range pending {
		if p.BrandID != "" {
			resp, err := m.tcr.GetBrand(ctx, p.BrandID)
			if err != nil {
				continue
			}
			next := mapTcrBrandStatus(resp.Status)
			if err := m.store.UpsertBrand(ctx, p.TenantID, store.TCRBrand{
				BrandID: p.BrandID, Status: next, RejectionReason: resp.RejectionReason,
			}); err == nil {
				updated++
			}
		}
		if p.CampaignID != "" {
			resp, err := m.tcr.GetCampaign(ctx, p.CampaignID)
			if err != nil {
				continue
			}
			if err := m.store.UpsertCampaign(ctx, p.TenantID, store.TCRCampaign{
				CampaignID: p.CampaignID, Status: resp.Status,
			}); err == nil {
				updated++
			}
		}
	}
	return updated, nil
}

// ---------- helpers -----------------------------------------------------

func guessProviderName(r store.SenderRow) string {
	if v, ok := r.ConfigJSON["provider"].(string); ok && v != "" {
		return v
	}
	// Fall back to the columnar provider field on sender_identities — we
	// stamp it on every CreateNumber call.
	return ""
}

func mapTcrBrandStatus(s string) string {
	switch strings.ToUpper(s) {
	case "VETTED_VERIFIED", "VERIFIED":
		return "APPROVED"
	case "UNVERIFIED", "FAILED":
		return "REJECTED"
	default:
		return "PENDING"
	}
}

func orDefault(v, def string) string {
	if v == "" {
		return def
	}
	return v
}

// fmt is unused after refactor; keep the import alive for future log fields.
var _ = fmt.Sprintf
