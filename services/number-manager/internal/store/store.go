// Postgres access.
//
// Numbers live in `sender_identities` (kind = SMS_LONG_CODE etc.). TCR
// brands and campaigns live in `tenants.metadata_json->'tcr'->'brands'`
// and `tenants.metadata_json->'tcr'->'campaigns'` — same convention as
// the control-plane NumbersService uses, so the dashboard reads stay
// canonical.
//
// Pending port-ins are tracked in `sender_identities.config_json->'port'`
// and the poll worker scans for them with a partial index hint.

package store

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

type Store struct {
	pool *pgxpool.Pool
}

func New(ctx context.Context, dsn string) (*Store, error) {
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		return nil, err
	}
	pCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := pool.Ping(pCtx); err != nil {
		pool.Close()
		return nil, err
	}
	return &Store{pool: pool}, nil
}

func (s *Store) Close() { s.pool.Close() }

// ---------- Sender identities (numbers) ---------------------------------

type SenderRow struct {
	ID          uuid.UUID
	TenantID    uuid.UUID
	ProjectID   uuid.UUID
	Kind        string
	Address     string
	CountryCode *string
	Status      string
	ConfigJSON  map[string]any
}

// CreateNumber inserts a sender_identities row for a freshly-provisioned
// or freshly-port-in number. `kind` is one of SMS_LONG_CODE / SMS_SHORT_CODE
// / SMS_TOLL_FREE. Status starts PENDING — the carrier webhook (or the
// poll worker) flips to ACTIVE once provisioning settles.
func (s *Store) CreateNumber(
	ctx context.Context,
	tenantID, projectID uuid.UUID,
	kind, address string,
	provider string,
	countryCode string,
	config map[string]any,
) (*SenderRow, error) {
	id := uuid.New()
	cfg, err := json.Marshal(config)
	if err != nil {
		return nil, err
	}
	_, err = s.pool.Exec(ctx, `
		INSERT INTO sender_identities
			(id, tenant_id, project_id, kind, display_name, address,
			 provider, country_code, capabilities, status, config_json)
		VALUES ($1, $2, $3, $4, $5, $5, $6, $7,
		        ARRAY['SMS']::TEXT[], 'PENDING', $8::jsonb)`,
		id, tenantID, projectID, kind, address, provider,
		nullIfEmpty(countryCode), cfg)
	if err != nil {
		return nil, err
	}
	return &SenderRow{
		ID: id, TenantID: tenantID, ProjectID: projectID,
		Kind: kind, Address: address, Status: "PENDING",
		ConfigJSON: config,
	}, nil
}

func (s *Store) GetNumber(ctx context.Context, tenantID, projectID, id uuid.UUID) (*SenderRow, error) {
	row := s.pool.QueryRow(ctx, `
		SELECT id, tenant_id, project_id, kind, address, country_code, status, config_json
		FROM sender_identities
		WHERE id = $1 AND tenant_id = $2 AND project_id = $3`,
		id, tenantID, projectID)
	r := &SenderRow{}
	var cfg []byte
	err := row.Scan(&r.ID, &r.TenantID, &r.ProjectID, &r.Kind, &r.Address,
		&r.CountryCode, &r.Status, &cfg)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	r.ConfigJSON = map[string]any{}
	_ = json.Unmarshal(cfg, &r.ConfigJSON)
	return r, nil
}

// SetStatus transitions a number — used by both the user-facing suspend
// flow and the carrier-webhook ACTIVE flip.
func (s *Store) SetStatus(ctx context.Context, id uuid.UUID, status string) error {
	col := "updated_at"
	switch status {
	case "ACTIVE":
		col = "verified_at"
	case "RETIRED":
		col = "retired_at"
	}
	_, err := s.pool.Exec(ctx, `
		UPDATE sender_identities
		SET status = $2,
		    `+col+` = now(),
		    updated_at = now()
		WHERE id = $1`,
		id, status)
	return err
}

// MergeConfig deep-merges `patch` into config_json. Used to stamp port
// progression, TCR campaign assignment, etc.
func (s *Store) MergeConfig(ctx context.Context, id uuid.UUID, patch map[string]any) error {
	raw, err := json.Marshal(patch)
	if err != nil {
		return err
	}
	_, err = s.pool.Exec(ctx, `
		UPDATE sender_identities
		SET config_json = COALESCE(config_json, '{}'::jsonb) || $2::jsonb,
		    updated_at = now()
		WHERE id = $1`,
		id, raw)
	return err
}

// PendingPorts returns sender rows whose port lifecycle is in flight.
// The poll worker calls this on every tick.
func (s *Store) PendingPorts(ctx context.Context, limit int) ([]SenderRow, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT id, tenant_id, project_id, kind, address, country_code, status, config_json
		FROM sender_identities
		WHERE config_json->'port'->>'status' IN ('SUBMITTED','PENDING','APPROVED')
		ORDER BY updated_at ASC
		LIMIT $1`, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []SenderRow
	for rows.Next() {
		r := SenderRow{}
		var cfg []byte
		if err := rows.Scan(&r.ID, &r.TenantID, &r.ProjectID, &r.Kind, &r.Address,
			&r.CountryCode, &r.Status, &cfg); err != nil {
			return nil, err
		}
		r.ConfigJSON = map[string]any{}
		_ = json.Unmarshal(cfg, &r.ConfigJSON)
		out = append(out, r)
	}
	return out, rows.Err()
}

// ---------- TCR (brands / campaigns in tenants.metadata_json) ----------

type TCRBrand struct {
	BrandID         string `json:"brandId"`
	LegalName       string `json:"legalName"`
	EIN             string `json:"ein"`
	Vertical        string `json:"vertical"`
	Status          string `json:"status"` // PENDING | APPROVED | REJECTED
	RejectionReason string `json:"rejectionReason,omitempty"`
	SubmittedAt     string `json:"submittedAt"`
}

type TCRCampaign struct {
	CampaignID     string   `json:"campaignId"`
	BrandID        string   `json:"brandId"`
	UseCase        string   `json:"useCase"`
	Description    string   `json:"description"`
	SampleMessages []string `json:"sampleMessages"`
	Status         string   `json:"status"`
	SubmittedAt    string   `json:"submittedAt"`
}

// UpsertBrand merges a brand record under tenants.metadata_json.tcr.brands.
func (s *Store) UpsertBrand(ctx context.Context, tenantID uuid.UUID, brand TCRBrand) error {
	patch := map[string]any{
		"tcr": map[string]any{
			"brands": map[string]TCRBrand{brand.BrandID: brand},
		},
	}
	raw, err := json.Marshal(patch)
	if err != nil {
		return err
	}
	_, err = s.pool.Exec(ctx, `
		UPDATE tenants
		SET metadata_json = jsonb_set(
		      COALESCE(metadata_json, '{}'::jsonb),
		      '{tcr,brands,`+brand.BrandID+`}',
		      ($2::jsonb)->'tcr'->'brands'->'`+brand.BrandID+`',
		      true
		    ),
		    updated_at = now()
		WHERE id = $1`,
		tenantID, raw)
	return err
}

// UpsertCampaign merges a campaign under tenants.metadata_json.tcr.campaigns.
func (s *Store) UpsertCampaign(ctx context.Context, tenantID uuid.UUID, c TCRCampaign) error {
	patch := map[string]any{
		"tcr": map[string]any{
			"campaigns": map[string]TCRCampaign{c.CampaignID: c},
		},
	}
	raw, err := json.Marshal(patch)
	if err != nil {
		return err
	}
	_, err = s.pool.Exec(ctx, `
		UPDATE tenants
		SET metadata_json = jsonb_set(
		      COALESCE(metadata_json, '{}'::jsonb),
		      '{tcr,campaigns,`+c.CampaignID+`}',
		      ($2::jsonb)->'tcr'->'campaigns'->'`+c.CampaignID+`',
		      true
		    ),
		    updated_at = now()
		WHERE id = $1`,
		tenantID, raw)
	return err
}

// ListPendingTCR walks every tenant and yields PENDING brand + campaign
// IDs so the poll worker can refresh them. Cheap because most tenants
// have zero TCR rows; the JSONB path filter ignores them.
func (s *Store) ListPendingTCR(ctx context.Context) ([]PendingTCR, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT id, metadata_json
		FROM tenants
		WHERE metadata_json ? 'tcr'
		  AND deleted_at IS NULL`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []PendingTCR
	for rows.Next() {
		var id uuid.UUID
		var meta []byte
		if err := rows.Scan(&id, &meta); err != nil {
			return nil, err
		}
		var doc tcrEnvelope
		if err := json.Unmarshal(meta, &doc); err != nil {
			continue
		}
		for _, b := range doc.TCR.Brands {
			if b.Status == "PENDING" || b.Status == "SUBMITTED" {
				out = append(out, PendingTCR{TenantID: id, BrandID: b.BrandID})
			}
		}
		for _, c := range doc.TCR.Campaigns {
			if c.Status == "PENDING" || c.Status == "SUBMITTED" {
				out = append(out, PendingTCR{TenantID: id, CampaignID: c.CampaignID})
			}
		}
	}
	return out, rows.Err()
}

type PendingTCR struct {
	TenantID   uuid.UUID
	BrandID    string
	CampaignID string
}

type tcrEnvelope struct {
	TCR struct {
		Brands    map[string]TCRBrand    `json:"brands"`
		Campaigns map[string]TCRCampaign `json:"campaigns"`
	} `json:"tcr"`
}

var ErrNotFound = errors.New("not found")

func nullIfEmpty(s string) any {
	if s == "" {
		return nil
	}
	return s
}
