// HTTP surface.
//
// Mirrors the control-plane NumbersService — the control plane is the
// front-door for the dashboard, but it delegates to this service for
// anything that hits TCR or a carrier API. Keeps the NestJS process
// thin and the heavy I/O on a Go service that can scale independently.

package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"strconv"

	"github.com/google/uuid"
	"go.uber.org/zap"

	"github.com/com0/com0/services/number-manager/internal/lifecycle"
	"github.com/com0/com0/services/number-manager/internal/provider"
)

type API struct {
	mgr *lifecycle.Manager
	log *zap.Logger
}

func New(m *lifecycle.Manager, log *zap.Logger) *API {
	return &API{mgr: m, log: log}
}

func (a *API) Router() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"ok":true}`))
	})

	mux.HandleFunc("/v1/numbers/search", a.search)
	mux.HandleFunc("/v1/numbers/purchase", a.purchase)
	mux.HandleFunc("/v1/numbers/port-in", a.portIn)
	mux.HandleFunc("/v1/numbers/suspend", a.suspend)
	mux.HandleFunc("/v1/numbers/release", a.release)
	mux.HandleFunc("/v1/numbers/assign-campaign", a.assignCampaign)

	mux.HandleFunc("/v1/tcr/brands", a.registerBrand)
	mux.HandleFunc("/v1/tcr/campaigns", a.registerCampaign)
	return mux
}

// ---------- Numbers -----------------------------------------------------

type searchReq struct {
	ProviderName string   `json:"providerName"`
	CountryCode  string   `json:"countryCode"`
	AreaCode     string   `json:"areaCode"`
	Contains     string   `json:"contains"`
	Capabilities []string `json:"capabilities"`
	Limit        int      `json:"limit"`
}

func (a *API) search(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var req searchReq
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "invalid json", http.StatusBadRequest)
		return
	}
	caps := make([]provider.Capability, 0, len(req.Capabilities))
	for _, c := range req.Capabilities {
		caps = append(caps, provider.Capability(c))
	}
	numbers, err := a.mgr.Search(r.Context(), lifecycle.SearchInput{
		ProviderName: req.ProviderName, CountryCode: req.CountryCode,
		AreaCode: req.AreaCode, Contains: req.Contains,
		Capabilities: caps, Limit: req.Limit,
	})
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"numbers": numbers})
}

type purchaseReq struct {
	TenantID     string `json:"tenantId"`
	ProjectID    string `json:"projectId"`
	ProviderName string `json:"providerName"`
	Address      string `json:"address"`
	ProviderRef  string `json:"providerRef"`
	Kind         string `json:"kind"`
}

func (a *API) purchase(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var req purchaseReq
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "invalid json", http.StatusBadRequest)
		return
	}
	tenantID, err := uuid.Parse(req.TenantID)
	if err != nil {
		http.Error(w, "invalid tenantId", http.StatusBadRequest)
		return
	}
	projectID, err := uuid.Parse(req.ProjectID)
	if err != nil {
		http.Error(w, "invalid projectId", http.StatusBadRequest)
		return
	}
	row, err := a.mgr.Purchase(r.Context(), lifecycle.PurchaseInput{
		TenantID: tenantID, ProjectID: projectID, ProviderName: req.ProviderName,
		Address: req.Address, ProviderRef: req.ProviderRef, Kind: req.Kind,
	})
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, row)
}

type portInReq struct {
	TenantID       string `json:"tenantId"`
	ProjectID      string `json:"projectId"`
	ProviderName   string `json:"providerName"`
	Address        string `json:"address"`
	LoaURL         string `json:"loaUrl"`
	CurrentCarrier string `json:"currentCarrier"`
}

func (a *API) portIn(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var req portInReq
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "invalid json", http.StatusBadRequest)
		return
	}
	tenantID, err := uuid.Parse(req.TenantID)
	if err != nil {
		http.Error(w, "invalid tenantId", http.StatusBadRequest)
		return
	}
	projectID, err := uuid.Parse(req.ProjectID)
	if err != nil {
		http.Error(w, "invalid projectId", http.StatusBadRequest)
		return
	}
	row, err := a.mgr.StartPortIn(r.Context(), lifecycle.PortInInput{
		TenantID: tenantID, ProjectID: projectID, ProviderName: req.ProviderName,
		Address: req.Address, LoaURL: req.LoaURL, CurrentCarrier: req.CurrentCarrier,
	})
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusAccepted, row)
}

type idReq struct {
	TenantID  string `json:"tenantId"`
	ProjectID string `json:"projectId"`
	ID        string `json:"id"`
	Reason    string `json:"reason,omitempty"`

	// AssignCampaign fields
	BrandID    string `json:"brandId,omitempty"`
	CampaignID string `json:"campaignId,omitempty"`
}

func (a *API) suspend(w http.ResponseWriter, r *http.Request) {
	a.simpleAction(w, r, func(ctx context.Context, t, p, n uuid.UUID, body idReq) error {
		return a.mgr.Suspend(ctx, t, p, n, body.Reason)
	})
}

func (a *API) release(w http.ResponseWriter, r *http.Request) {
	a.simpleAction(w, r, func(ctx context.Context, t, p, n uuid.UUID, body idReq) error {
		return a.mgr.Release(ctx, t, p, n)
	})
}

func (a *API) assignCampaign(w http.ResponseWriter, r *http.Request) {
	a.simpleAction(w, r, func(ctx context.Context, t, p, n uuid.UUID, body idReq) error {
		if body.CampaignID == "" {
			return badRequest("campaignId required")
		}
		return a.mgr.AssignCampaign(ctx, t, p, n, body.CampaignID, body.BrandID)
	})
}

func (a *API) simpleAction(
	w http.ResponseWriter, r *http.Request,
	do func(ctx context.Context, tenant, project, number uuid.UUID, body idReq) error,
) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var req idReq
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "invalid json", http.StatusBadRequest)
		return
	}
	t, e1 := uuid.Parse(req.TenantID)
	p, e2 := uuid.Parse(req.ProjectID)
	n, e3 := uuid.Parse(req.ID)
	if e1 != nil || e2 != nil || e3 != nil {
		http.Error(w, "invalid uuid", http.StatusBadRequest)
		return
	}
	if err := do(r.Context(), t, p, n, req); err != nil {
		writeErr(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// ---------- TCR ---------------------------------------------------------

type brandReq struct {
	TenantID    string `json:"tenantId"`
	DisplayName string `json:"displayName"`
	LegalName   string `json:"legalName"`
	EIN         string `json:"ein"`
	Country     string `json:"country"`
	Vertical    string `json:"vertical"`
	Website     string `json:"website"`
	Email       string `json:"email"`
	Phone       string `json:"phone"`
}

func (a *API) registerBrand(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var req brandReq
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "invalid json", http.StatusBadRequest)
		return
	}
	tenantID, err := uuid.Parse(req.TenantID)
	if err != nil {
		http.Error(w, "invalid tenantId", http.StatusBadRequest)
		return
	}
	b, err := a.mgr.RegisterBrand(r.Context(), lifecycle.BrandInput{
		TenantID: tenantID, DisplayName: req.DisplayName, LegalName: req.LegalName,
		EIN: req.EIN, Country: req.Country, Vertical: req.Vertical,
		Website: req.Website, Email: req.Email, Phone: req.Phone,
	})
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusAccepted, b)
}

type campaignReq struct {
	TenantID       string   `json:"tenantId"`
	BrandID        string   `json:"brandId"`
	UseCase        string   `json:"useCase"`
	Description    string   `json:"description"`
	SampleMessages []string `json:"sampleMessages"`
	OptInWorkflow  string   `json:"optInWorkflow"`
	HelpMessage    string   `json:"helpMessage"`
	OptOutKeywords []string `json:"optOutKeywords"`
}

func (a *API) registerCampaign(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var req campaignReq
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "invalid json", http.StatusBadRequest)
		return
	}
	tenantID, err := uuid.Parse(req.TenantID)
	if err != nil {
		http.Error(w, "invalid tenantId", http.StatusBadRequest)
		return
	}
	c, err := a.mgr.RegisterCampaign(r.Context(), lifecycle.CampaignInput{
		TenantID: tenantID, BrandID: req.BrandID, UseCase: req.UseCase,
		Description: req.Description, SampleMessages: req.SampleMessages,
		OptInWorkflow: req.OptInWorkflow, HelpMessage: req.HelpMessage,
		OptOutKeywords: req.OptOutKeywords,
	})
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, http.StatusAccepted, c)
}

// ---------- shared ------------------------------------------------------

type httpError struct {
	status int
	msg    string
}

func (e *httpError) Error() string { return e.msg }
func badRequest(m string) error    { return &httpError{status: http.StatusBadRequest, msg: m} }

func writeErr(w http.ResponseWriter, err error) {
	if e, ok := err.(*httpError); ok {
		http.Error(w, e.msg, e.status)
		return
	}
	http.Error(w, err.Error(), http.StatusInternalServerError)
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Length", strconv.Itoa(len(mustJSON(body))))
	w.WriteHeader(status)
	_, _ = w.Write(mustJSON(body))
}

func mustJSON(v any) []byte {
	b, err := json.Marshal(v)
	if err != nil {
		return []byte(`{"error":"marshal_failed"}`)
	}
	return b
}

