// Package verify owns the actual DNS lookups + scoring.
//
// We check three records on every email-domain probe:
//
//   - DKIM:  TXT at `<selector>._domainkey.<domain>` containing our
//            published public key. Required.
//   - SPF:   TXT at the apex starting with `v=spf1` and including either
//            `include:com0.dev` or our forwarder host. Recommended.
//   - DMARC: TXT at `_dmarc.<domain>` starting with `v=DMARC1`. Optional.
//
// All three are graded; a sender flips to VERIFIED only when DKIM is
// present + correct AND SPF includes our path. DMARC is reported but
// doesn't gate verification — the customer's policy choice is theirs.
package verify

import (
	"context"
	"net"
	"strings"
	"time"

	"github.com/com0/com0/services/dns-verifier/internal/store"
	"go.uber.org/zap"
)

const reCheckInterval = 60 * time.Second

type Scanner struct {
	store         *store.Store
	log           *zap.Logger
	dkimPublicKey string
	resolver      *net.Resolver
}

func NewScanner(s *store.Store, log *zap.Logger, dkimPublicKey string) *Scanner {
	return &Scanner{
		store:         s,
		log:           log,
		dkimPublicKey: dkimPublicKey,
		resolver:      net.DefaultResolver,
	}
}

// RunOnce scans up to `batch` pending email-domain rows and verifies each.
func (s *Scanner) RunOnce(ctx context.Context, batch int) {
	rows, err := s.store.ListPending(ctx, []string{"EMAIL_DOMAIN"}, batch)
	if err != nil {
		s.log.Warn("list pending", zap.Error(err))
		return
	}
	for _, row := range rows {
		if !row.LastCheckedAt.IsZero() && time.Since(row.LastCheckedAt) < reCheckInterval {
			continue
		}
		s.verifyOne(ctx, row)
	}
}

func (s *Scanner) verifyOne(ctx context.Context, row store.Pending) {
	checkCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()

	selector := row.LifecycleString("dkimSelector")
	domain := row.Identifier

	dkim := s.checkDKIM(checkCtx, selector, domain)
	spf := s.checkSPF(checkCtx, domain)
	dmarc := s.checkDMARC(checkCtx, domain)

	observed := map[string]any{
		"dkim":  dkim,
		"spf":   spf,
		"dmarc": dmarc,
	}

	required := dkim.OK && spf.OK
	if required {
		if err := s.store.MarkVerified(ctx, row.ID, observed); err != nil {
			s.log.Warn("mark verified", zap.String("id", row.ID), zap.Error(err))
			return
		}
		s.log.Info("verified", zap.String("domain", domain))
		return
	}
	if err := s.store.MarkChecked(ctx, row.ID, observed); err != nil {
		s.log.Warn("mark checked", zap.String("id", row.ID), zap.Error(err))
	}
}

// CheckResult is the per-record verdict the dashboard renders next to each
// sender. We deliberately don't pass back the raw TXT body because some
// providers wrap it across multiple chunks; the grade is what's useful.
type CheckResult struct {
	OK     bool   `json:"ok"`
	Reason string `json:"reason,omitempty"`
	Found  string `json:"found,omitempty"` // first matching record, truncated
}

func (s *Scanner) checkDKIM(ctx context.Context, selector, domain string) CheckResult {
	if selector == "" {
		return CheckResult{Reason: "no dkim selector configured (was the sender created via the dashboard?)"}
	}
	host := selector + "._domainkey." + domain
	records, err := s.resolver.LookupTXT(ctx, host)
	if err != nil {
		return CheckResult{Reason: "no DKIM TXT record at " + host}
	}
	for _, r := range records {
		if !strings.Contains(r, "v=DKIM1") {
			continue
		}
		if s.dkimPublicKey == "" || strings.Contains(r, s.dkimPublicKey) {
			return CheckResult{OK: true, Found: truncate(r, 80)}
		}
	}
	return CheckResult{Reason: "DKIM TXT present but public key doesn't match", Found: truncate(records[0], 80)}
}

func (s *Scanner) checkSPF(ctx context.Context, domain string) CheckResult {
	records, err := s.resolver.LookupTXT(ctx, domain)
	if err != nil {
		return CheckResult{Reason: "no TXT records at " + domain}
	}
	for _, r := range records {
		if !strings.HasPrefix(r, "v=spf1") {
			continue
		}
		if strings.Contains(r, "include:com0.dev") || strings.Contains(r, "include:_spf.com0.dev") {
			return CheckResult{OK: true, Found: truncate(r, 80)}
		}
		return CheckResult{
			Reason: "SPF record found but missing `include:com0.dev`",
			Found:  truncate(r, 80),
		}
	}
	return CheckResult{Reason: "no SPF TXT record (starting with v=spf1)"}
}

func (s *Scanner) checkDMARC(ctx context.Context, domain string) CheckResult {
	records, err := s.resolver.LookupTXT(ctx, "_dmarc."+domain)
	if err != nil {
		return CheckResult{Reason: "no _dmarc TXT record"}
	}
	for _, r := range records {
		if strings.HasPrefix(r, "v=DMARC1") {
			return CheckResult{OK: true, Found: truncate(r, 80)}
		}
	}
	return CheckResult{Reason: "TXT present at _dmarc but no v=DMARC1 line"}
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n] + "…"
}
