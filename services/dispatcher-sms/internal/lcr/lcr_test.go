package lcr

import "testing"

// The original sortCards was an inverted insertion sort that returned
// most-expensive-first and, because `j--` ran before `break`, wrote the key
// one slot too low and clobbered an element. These cases pin the documented
// contract: price ascending, deliverability descending on ties.
func TestSortCardsOrdersCheapestFirst(t *testing.T) {
	tests := []struct {
		name string
		in   []rateCard
		want []string
	}{
		{
			name: "orders by price ascending",
			in: []rateCard{
				{name: "twilio", priceMicros: 7500, deliverability: 0.98},
				{name: "plivo", priceMicros: 4200, deliverability: 0.91},
				{name: "sinch", priceMicros: 6100, deliverability: 0.95},
			},
			want: []string{"plivo", "sinch", "twilio"},
		},
		{
			name: "ties break on deliverability descending",
			in: []rateCard{
				{name: "cheap-unreliable", priceMicros: 4200, deliverability: 0.62},
				{name: "cheap-reliable", priceMicros: 4200, deliverability: 0.97},
			},
			want: []string{"cheap-reliable", "cheap-unreliable"},
		},
		{
			name: "already sorted input is preserved",
			in: []rateCard{
				{name: "a", priceMicros: 100, deliverability: 0.9},
				{name: "b", priceMicros: 200, deliverability: 0.9},
				{name: "c", priceMicros: 300, deliverability: 0.9},
			},
			want: []string{"a", "b", "c"},
		},
		{
			// The off-by-one in the old implementation surfaced here: the
			// last element was overwritten rather than shifted.
			name: "reversed input loses no element",
			in: []rateCard{
				{name: "e", priceMicros: 500, deliverability: 0.9},
				{name: "d", priceMicros: 400, deliverability: 0.9},
				{name: "c", priceMicros: 300, deliverability: 0.9},
				{name: "b", priceMicros: 200, deliverability: 0.9},
				{name: "a", priceMicros: 100, deliverability: 0.9},
			},
			want: []string{"a", "b", "c", "d", "e"},
		},
		{
			name: "single card",
			in:   []rateCard{{name: "only", priceMicros: 1, deliverability: 0.5}},
			want: []string{"only"},
		},
		{
			name: "empty",
			in:   nil,
			want: nil,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			sortCards(tc.in)
			if len(tc.in) != len(tc.want) {
				t.Fatalf("length changed: got %d cards, want %d", len(tc.in), len(tc.want))
			}
			for i, want := range tc.want {
				if tc.in[i].name != want {
					got := make([]string, len(tc.in))
					for j, c := range tc.in {
						got[j] = c.name
					}
					t.Fatalf("position %d: got %q, want %q (full order %v)", i, tc.in[i].name, want, got)
				}
			}
		})
	}
}

func TestE164ToISO2(t *testing.T) {
	tests := []struct {
		in   string
		want string
	}{
		{"+14155551234", "US"},
		{"14155551234", "US"},   // leading + is optional
		{"+919876543210", "IN"}, // 2-digit prefix
		{"+447700900123", "GB"},
		{"+8613800138000", "CN"},
		{"+35311234567", "IE"},   // 3-digit prefix
		{"+85298765432", "HK"},   // 3-digit shadows the 2-digit "85"
		{"+17875551234", "PR"},   // 4-digit shadows "1" -> US
		{"+18765551234", "JM"},   // ditto
		{"+9715012345678", "AE"}, // 3-digit
		{"+99912345", ""},        // unknown prefix
		{"", ""},
		{"+", ""},
		{"+79161234567", "RU"},
		// Guard clause rejects anything shorter than 2 chars, so a bare
		// country code never resolves.
		{"7", ""},
	}
	for _, tc := range tests {
		if got := E164ToISO2(tc.in); got != tc.want {
			t.Errorf("E164ToISO2(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}
