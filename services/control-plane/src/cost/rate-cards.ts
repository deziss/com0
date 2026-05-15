// Channel + country rate cards. Source of truth for every "what would
// this send cost?" question across the platform. We deliberately keep
// these in code (instead of seeding a database table) for two reasons:
//
//   1. They change with PR-velocity — a code review + git history is
//      the audit trail we want, not a row anyone with admin can mutate.
//   2. The dispatcher hot path reads these millions of times a day; a
//      module import is free, a Postgres round-trip is not.
//
// All prices are in **micro-USD per unit** (e.g., 7500 = $0.0075).
// Provider rates are wholesale; `marginMicros` is what Com0 takes on top.
// Customers can opt for **pass-through** pricing (Business+ tier) — in
// which case `marginMicros` is replaced by a flat platform fee added to
// the invoice, not the per-send line.

export type RateChannel = 'EMAIL' | 'SMS' | 'WHATSAPP' | 'PUSH' | 'VOICE' | 'RCS';

export interface ProviderRate {
  provider: string;
  unit: 'message' | 'segment' | 'minute';
  providerMicros: number;
  marginMicros: number;
}

export interface CountryRateCard {
  channel: RateChannel;
  countryCode: string;       // ISO-3166 alpha-2 ('*' for global)
  countryName: string;
  providers: ProviderRate[];
}

// Tax rates by destination — applied to the marketplace fee, not the
// pass-through carrier cost (which is sourced from a US merchant of record).
export const TAX_RATES: Record<string, { rate: number; label: string }> = {
  IN: { rate: 0.18, label: 'GST' },
  GB: { rate: 0.20, label: 'VAT' },
  DE: { rate: 0.19, label: 'VAT' },
  FR: { rate: 0.20, label: 'VAT' },
  ES: { rate: 0.21, label: 'VAT' },
  IT: { rate: 0.22, label: 'VAT' },
  AU: { rate: 0.10, label: 'GST' },
  BR: { rate: 0.17, label: 'ICMS' },
  US: { rate: 0.00, label: 'no sales tax (services)' },
};

// SMS rates per *segment* (160 GSM-7 chars or 70 UCS-2 chars). Long
// messages cost N segments — that's why we report `segments` separately.
const SMS_CARDS: CountryRateCard[] = [
  {
    channel: 'SMS',
    countryCode: 'US',
    countryName: 'United States',
    providers: [
      { provider: 'twilio', unit: 'segment', providerMicros: 7900, marginMicros: 1100 },
      { provider: 'vonage', unit: 'segment', providerMicros: 7400, marginMicros: 1100 },
      { provider: 'plivo', unit: 'segment', providerMicros: 6800, marginMicros: 1100 },
    ],
  },
  {
    channel: 'SMS',
    countryCode: 'GB',
    countryName: 'United Kingdom',
    providers: [
      { provider: 'twilio', unit: 'segment', providerMicros: 35000, marginMicros: 4000 },
      { provider: 'vonage', unit: 'segment', providerMicros: 32000, marginMicros: 4000 },
      { provider: 'messagebird', unit: 'segment', providerMicros: 30000, marginMicros: 4000 },
    ],
  },
  {
    channel: 'SMS',
    countryCode: 'IN',
    countryName: 'India',
    providers: [
      { provider: 'gupshup', unit: 'segment', providerMicros: 1800, marginMicros: 400 },
      { provider: 'msg91', unit: 'segment', providerMicros: 2000, marginMicros: 400 },
      { provider: 'kaleyra', unit: 'segment', providerMicros: 2100, marginMicros: 400 },
    ],
  },
  {
    channel: 'SMS',
    countryCode: 'DE',
    countryName: 'Germany',
    providers: [
      { provider: 'twilio', unit: 'segment', providerMicros: 79000, marginMicros: 6000 },
      { provider: 'sinch', unit: 'segment', providerMicros: 72000, marginMicros: 6000 },
    ],
  },
  {
    channel: 'SMS',
    countryCode: 'BR',
    countryName: 'Brazil',
    providers: [
      { provider: 'zenvia', unit: 'segment', providerMicros: 28000, marginMicros: 3000 },
      { provider: 'twilio', unit: 'segment', providerMicros: 32000, marginMicros: 3000 },
    ],
  },
];

const EMAIL_CARDS: CountryRateCard[] = [
  {
    channel: 'EMAIL',
    countryCode: '*',
    countryName: 'Global',
    providers: [
      { provider: 'ses', unit: 'message', providerMicros: 100, marginMicros: 50 },
      { provider: 'sendgrid', unit: 'message', providerMicros: 350, marginMicros: 100 },
      { provider: 'postmark', unit: 'message', providerMicros: 750, marginMicros: 150 },
    ],
  },
];

const WHATSAPP_CARDS: CountryRateCard[] = [
  {
    channel: 'WHATSAPP',
    countryCode: 'US',
    countryName: 'United States',
    providers: [
      // Meta charges per *conversation* — utility/auth/marketing tiers differ.
      // We approximate the marketing tier here; the dispatcher picks the
      // category-correct rate at send time.
      { provider: 'meta', unit: 'message', providerMicros: 14400, marginMicros: 2000 },
    ],
  },
  {
    channel: 'WHATSAPP',
    countryCode: 'IN',
    countryName: 'India',
    providers: [
      { provider: 'meta', unit: 'message', providerMicros: 720, marginMicros: 200 },
      { provider: '360dialog', unit: 'message', providerMicros: 700, marginMicros: 200 },
    ],
  },
];

const VOICE_CARDS: CountryRateCard[] = [
  {
    channel: 'VOICE',
    countryCode: 'US',
    countryName: 'United States (outbound)',
    providers: [
      { provider: 'twilio', unit: 'minute', providerMicros: 13000, marginMicros: 2000 },
      { provider: 'telnyx', unit: 'minute', providerMicros: 7000, marginMicros: 2000 },
    ],
  },
  {
    channel: 'VOICE',
    countryCode: 'GB',
    countryName: 'United Kingdom (outbound)',
    providers: [
      { provider: 'twilio', unit: 'minute', providerMicros: 80000, marginMicros: 5000 },
    ],
  },
];

const PUSH_CARDS: CountryRateCard[] = [
  {
    channel: 'PUSH',
    countryCode: '*',
    countryName: 'Global',
    providers: [
      { provider: 'fcm', unit: 'message', providerMicros: 0, marginMicros: 30 },
      { provider: 'apns', unit: 'message', providerMicros: 0, marginMicros: 30 },
    ],
  },
];

const RCS_CARDS: CountryRateCard[] = [
  {
    channel: 'RCS',
    countryCode: 'US',
    countryName: 'United States',
    providers: [
      { provider: 'google-rbm', unit: 'message', providerMicros: 9000, marginMicros: 1500 },
    ],
  },
];

export const RATE_CARDS: CountryRateCard[] = [
  ...SMS_CARDS,
  ...EMAIL_CARDS,
  ...WHATSAPP_CARDS,
  ...VOICE_CARDS,
  ...PUSH_CARDS,
  ...RCS_CARDS,
];

export function findCard(channel: RateChannel, countryCode: string): CountryRateCard | undefined {
  // Exact match first; fall back to '*' for channels billed globally.
  return (
    RATE_CARDS.find((c) => c.channel === channel && c.countryCode === countryCode) ??
    RATE_CARDS.find((c) => c.channel === channel && c.countryCode === '*')
  );
}
