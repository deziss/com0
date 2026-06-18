// Package lcr implements Least-Cost Routing for SMS.
//
// Resolution order:
//   1. In-process cache (TTL 5 min) keyed by countryCode+trafficType.
//   2. sms_routing_decisions table — pre-computed nightly by the
//      control-plane's routing-optimizer service.
//   3. Live rate-card query (sms_rate_cards) — fallback when the
//      pre-computed table has no entry or is stale (>1 h).
//
// Callers receive a []string of provider names ordered cheapest-first for
// the destination. The consumer then reorders its ProviderConfig slice to
// match before iterating.
package lcr

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"go.uber.org/zap"
)

// Resolver applies LCR ordering to a provider list.
type Resolver struct {
	pool *pgxpool.Pool
	log  *zap.Logger

	mu    sync.RWMutex
	cache map[string]cachedEntry
}

type cachedEntry struct {
	providers []string
	expiry    time.Time
}

const cacheTTL = 5 * time.Minute

func New(pool *pgxpool.Pool, log *zap.Logger) *Resolver {
	return &Resolver{
		pool:  pool,
		log:   log,
		cache: make(map[string]cachedEntry),
	}
}

// Resolve returns provider names in LCR order for the given E.164 destination.
// Returns nil when no rate-card data exists (caller keeps original priority order).
func (r *Resolver) Resolve(ctx context.Context, toE164 string) []string {
	country := E164ToISO2(toE164)
	if country == "" {
		return nil
	}

	cacheKey := country + ":ALL"

	r.mu.RLock()
	if entry, ok := r.cache[cacheKey]; ok && time.Now().Before(entry.expiry) {
		r.mu.RUnlock()
		return entry.providers
	}
	r.mu.RUnlock()

	providers, err := r.resolve(ctx, country)
	if err != nil {
		r.log.Debug("lcr resolve failed, keeping priority order",
			zap.String("country", country), zap.Error(err))
		return nil
	}

	r.mu.Lock()
	r.cache[cacheKey] = cachedEntry{providers: providers, expiry: time.Now().Add(cacheTTL)}
	r.mu.Unlock()

	return providers
}

func (r *Resolver) resolve(ctx context.Context, countryCode string) ([]string, error) {
	// Try pre-computed routing decisions first (refreshed by routing-optimizer).
	const q1 = `
		SELECT providers
		FROM sms_routing_decisions
		WHERE country_code = $1
		  AND carrier_mccmnc = ''
		  AND traffic_type = 'ALL'
		  AND refreshed_at > now() - interval '1 hour'
		LIMIT 1`
	row := r.pool.QueryRow(ctx, q1, countryCode)
	var raw []byte
	if err := row.Scan(&raw); err == nil && len(raw) > 0 {
		var names []string
		if json.Unmarshal(raw, &names) == nil && len(names) > 0 {
			return names, nil
		}
	}

	// Live fallback: aggregate sms_rate_cards for this country, order by
	// price_micros ASC then deliverability_hint DESC.
	const q2 = `
		SELECT DISTINCT ON (provider)
		       provider,
		       price_micros,
		       COALESCE(deliverability_hint, 0.5) AS dh
		FROM sms_rate_cards
		WHERE (country_code = $1 OR country_code IS NULL)
		  AND direction = 'OUTBOUND'
		  AND (traffic_type = 'ALL' OR traffic_type = 'TRANSACTIONAL')
		  AND (effective_until IS NULL OR effective_until > now())
		  AND effective_from <= now()
		ORDER BY provider, effective_from DESC`

	rows, err := r.pool.Query(ctx, q2, countryCode)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	type card struct {
		name          string
		priceMicros   int64
		deliverability float64
	}
	var cards []card
	for rows.Next() {
		var c card
		if err := rows.Scan(&c.name, &c.priceMicros, &c.deliverability); err != nil {
			continue
		}
		cards = append(cards, c)
	}
	if rows.Err() != nil {
		return nil, rows.Err()
	}
	if len(cards) == 0 {
		return nil, errors.New("no rate cards for country")
	}

	// Sort: cheapest first; tie-break deliverability desc.
	sortCards(cards)

	names := make([]string, len(cards))
	for i, c := range cards {
		names[i] = strings.ToLower(c.name)
	}
	return names, nil
}

// sortCards sorts in-place: price_micros ASC, deliverability DESC.
func sortCards(cards []card) {
	// Insertion sort — list is typically 2–6 items.
	for i := 1; i < len(cards); i++ {
		key := cards[i]
		j := i - 1
		for j >= 0 {
			a, b := cards[j], key
			less := a.priceMicros < b.priceMicros ||
				(a.priceMicros == b.priceMicros && a.deliverability > b.deliverability)
			if !less {
				j--
				break
			}
			cards[j+1] = cards[j]
			j--
		}
		cards[j+1] = key
	}
}

// ---------- E.164 prefix → ISO-2 ----------------------------------------

// E164ToISO2 extracts a 2-letter country code from an E.164 phone number.
// Returns "" if unknown.
func E164ToISO2(e164 string) string {
	if len(e164) < 2 {
		return ""
	}
	// Strip leading +
	s := e164
	if s[0] == '+' {
		s = s[1:]
	}
	if len(s) == 0 {
		return ""
	}

	// Try longest match first (4 digits → 3 digits → 2 digits → 1 digit).
	for prefixLen := 4; prefixLen >= 1; prefixLen-- {
		if len(s) < prefixLen {
			continue
		}
		if iso := prefixMap[s[:prefixLen]]; iso != "" {
			return iso
		}
	}
	return ""
}

// prefixMap: dial-prefix → ISO-3166-1 alpha-2.
// Covers top ~60 countries by SMS volume. Longer prefixes shadow shorter
// ones (e.g., "1787" → "PR" shadows "1" → "US").
var prefixMap = map[string]string{
	// North America (NANP)
	"1": "US",
	// US territories & NANP members
	"1787": "PR", "1939": "PR", // Puerto Rico
	"1876": "JM",               // Jamaica
	"1868": "TT",               // Trinidad & Tobago
	"1649": "TC",               // Turks & Caicos
	"1242": "BS",               // Bahamas

	// Russia & CIS
	"7": "RU",

	// Europe
	"20":  "EG",
	"27":  "ZA",
	"30":  "GR",
	"31":  "NL",
	"32":  "BE",
	"33":  "FR",
	"34":  "ES",
	"36":  "HU",
	"39":  "IT",
	"40":  "RO",
	"41":  "CH",
	"43":  "AT",
	"44":  "GB",
	"45":  "DK",
	"46":  "SE",
	"47":  "NO",
	"48":  "PL",
	"49":  "DE",
	"351": "PT",
	"352": "LU",
	"353": "IE",
	"358": "FI",
	"370": "LT",
	"371": "LV",
	"372": "EE",
	"380": "UA",
	"381": "RS",

	// Americas
	"51": "PE",
	"52": "MX",
	"54": "AR",
	"55": "BR",
	"56": "CL",
	"57": "CO",
	"58": "VE",

	// Asia-Pacific
	"60":  "MY",
	"61":  "AU",
	"62":  "ID",
	"63":  "PH",
	"64":  "NZ",
	"65":  "SG",
	"66":  "TH",
	"81":  "JP",
	"82":  "KR",
	"84":  "VN",
	"86":  "CN",
	"852": "HK",
	"853": "MO",
	"886": "TW",

	// Middle East & Central Asia
	"90": "TR",
	"91": "IN",
	"92": "PK",
	"93": "AF",
	"94": "LK",
	"95": "MM",
	"98": "IR",

	"971": "AE",
	"966": "SA",
	"972": "IL",
	"965": "KW",
	"974": "QA",
	"973": "BH",
	"968": "OM",
	"962": "JO",
	"961": "LB",
	"964": "IQ",

	// Africa
	"212": "MA",
	"213": "DZ",
	"216": "TN",
	"218": "LY",
	"234": "NG",
	"254": "KE",
	"255": "TZ",
	"256": "UG",
	"260": "ZM",
	"263": "ZW",

	// Canada (NANP, same prefix as US but listed for clarity)
	// Note: "1" already maps to "US"; Canada shares the NANP.
	// For LCR we treat Canada as a separate market via carrier MCC-MNC;
	// this prefix map is country-level only.
}
