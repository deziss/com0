// Quiet-hours enforcement.
//
// Most jurisdictions cap when commercial SMS / voice can land in the
// recipient's pocket. The dispatcher checks this service before every
// outbound; if the recipient's local time is inside a quiet window,
// the message is automatically scheduled forward to the next allowed
// hour (or rejected outright if the channel + jurisdiction combo
// requires no-bypass).
//
// Three concerns:
//
//   1. Statutory windows — TCPA (US 8am–9pm local), CAN-SPAM, India's
//      DND between 9pm–9am, EU PECR generally 8am–8pm, etc. We codify
//      the conservative version of each rule. Customer can override
//      *down* (tighter) but not *up* (more permissive).
//
//   2. Per-tenant overrides — some senders have B2B traffic that's
//      legitimately fine outside business hours (alerts, OTPs).
//      `policy.exempt` lifts the constraint per channel.
//
//   3. Per-recipient timezone — we resolve via the contact row first,
//      then fall back to a country lookup from the E.164 prefix.
//
// The decision shape returned is the same regardless of channel so
// the dispatcher does not branch on jurisdiction.

import { Injectable } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';

export type Channel = 'EMAIL' | 'SMS' | 'WHATSAPP' | 'PUSH' | 'VOICE' | 'RCS';

export interface QuietHoursDecision {
  // Within the quiet window?
  inQuietHours: boolean;
  // What we'll do.
  action: 'ALLOW' | 'DEFER' | 'BLOCK';
  // ISO timestamp the dispatcher should schedule for, when action=DEFER.
  scheduledFor: string | null;
  // Human-readable reason for the audit log.
  reason: string;
  // Source of the timezone we used.
  timezoneSource: 'contact' | 'country-prefix' | 'default-utc';
  // The rule we matched (TCPA, DND-IN, PECR, etc).
  ruleKey: string;
}

interface RuleWindow {
  channels: Channel[];
  // 24-hour clock boundaries (inclusive of start, exclusive of end).
  startHour: number;          // e.g. 9 → "9 am local"
  endHour: number;            // e.g. 21 → "9 pm local"
  // If true the rule cannot be exempted — the dispatcher hard-blocks
  // outside the window.
  noBypass?: boolean;
  // If true (default), out-of-window sends are deferred forward.
  deferOutsideWindow?: boolean;
}

interface CountryRule {
  key: string;
  countryCodes: string[];     // ISO-3166 alpha-2
  description: string;
  windows: RuleWindow[];
}

const RULES: CountryRule[] = [
  {
    key: 'TCPA-US',
    countryCodes: ['US', 'CA'],
    description: 'TCPA — commercial SMS + voice 8am–9pm recipient local time.',
    windows: [
      { channels: ['SMS', 'VOICE'], startHour: 8, endHour: 21, deferOutsideWindow: true },
    ],
  },
  {
    key: 'DND-IN',
    countryCodes: ['IN'],
    description: 'TRAI DND — 9am–9pm local; promotional SMS hard-blocked outside.',
    windows: [
      { channels: ['SMS'], startHour: 9, endHour: 21, noBypass: true, deferOutsideWindow: true },
      { channels: ['VOICE'], startHour: 9, endHour: 21, noBypass: true, deferOutsideWindow: true },
    ],
  },
  {
    key: 'PECR-EU',
    countryCodes: ['GB', 'DE', 'FR', 'ES', 'IT', 'NL', 'PL', 'SE', 'DK', 'NO', 'FI', 'IE', 'BE', 'AT', 'PT'],
    description: 'PECR / national equivalents — direct marketing SMS 8am–8pm local.',
    windows: [
      { channels: ['SMS', 'VOICE'], startHour: 8, endHour: 20, deferOutsideWindow: true },
    ],
  },
  {
    key: 'GENERIC-DAY',
    countryCodes: ['*'],
    description: 'Default: avoid commercial SMS / voice 9pm–9am recipient local time.',
    windows: [
      { channels: ['SMS', 'VOICE'], startHour: 9, endHour: 21, deferOutsideWindow: true },
    ],
  },
];

const COUNTRY_PREFIXES: { prefix: string; cc: string }[] = [
  { prefix: '+1', cc: 'US' },
  { prefix: '+44', cc: 'GB' },
  { prefix: '+91', cc: 'IN' },
  { prefix: '+49', cc: 'DE' },
  { prefix: '+33', cc: 'FR' },
  { prefix: '+34', cc: 'ES' },
  { prefix: '+39', cc: 'IT' },
  { prefix: '+31', cc: 'NL' },
  { prefix: '+48', cc: 'PL' },
  { prefix: '+46', cc: 'SE' },
  { prefix: '+45', cc: 'DK' },
  { prefix: '+47', cc: 'NO' },
  { prefix: '+358', cc: 'FI' },
  { prefix: '+353', cc: 'IE' },
  { prefix: '+32', cc: 'BE' },
  { prefix: '+43', cc: 'AT' },
  { prefix: '+351', cc: 'PT' },
  { prefix: '+61', cc: 'AU' },
  { prefix: '+81', cc: 'JP' },
  { prefix: '+86', cc: 'CN' },
  { prefix: '+55', cc: 'BR' },
  { prefix: '+52', cc: 'MX' },
];

@Injectable()
export class QuietHoursService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Hot path ----------------------------------------------------
  //
  // Called by the message service before every outbound. ~1 ms typical.
  // Result is cached at the dispatcher layer per (tenant, country) for
  // a few seconds since the rule shape is stable.

  async decide(input: {
    tenantId: string;
    projectId: string;
    channel: Channel;
    recipientIdentifier: string;
    contactId?: string;
    nowIsoOverride?: string;
  }): Promise<QuietHoursDecision> {
    const channel = input.channel;
    if (channel === 'EMAIL' || channel === 'PUSH') {
      // Email + push aren't quiet-hours-restricted in any jurisdiction
      // we cover today. Bypass cleanly — keeps the hot path fast and
      // operators don't get false-positive deferrals.
      return {
        inQuietHours: false,
        action: 'ALLOW',
        scheduledFor: null,
        reason: 'channel not subject to quiet hours',
        timezoneSource: 'default-utc',
        ruleKey: 'NONE',
      };
    }

    const { tz, source } = await this.resolveTimezone(input.contactId, input.recipientIdentifier);
    const country = pickCountry(input.recipientIdentifier);
    const rule = pickRule(country);
    const exempt = await this.tenantExempt(input.tenantId, input.projectId, rule.key, channel);

    const now = input.nowIsoOverride ? new Date(input.nowIsoOverride) : new Date();
    const window = rule.windows.find((w) => w.channels.includes(channel));
    if (!window) {
      return {
        inQuietHours: false,
        action: 'ALLOW',
        scheduledFor: null,
        reason: 'no window applies for this channel',
        timezoneSource: source,
        ruleKey: rule.key,
      };
    }
    const localHour = hourInTimezone(now, tz);
    const isInWindow = localHour >= window.startHour && localHour < window.endHour;
    if (isInWindow) {
      return {
        inQuietHours: false,
        action: 'ALLOW',
        scheduledFor: null,
        reason: `inside permitted window ${window.startHour}:00–${window.endHour}:00 (${tz})`,
        timezoneSource: source,
        ruleKey: rule.key,
      };
    }
    // Outside window. Decide between BLOCK / DEFER / ALLOW.
    if (window.noBypass) {
      // Tenant cannot exempt a no-bypass rule (legal hard-stop).
      const next = nextWindowStart(now, tz, window.startHour);
      return {
        inQuietHours: true,
        action: window.deferOutsideWindow ? 'DEFER' : 'BLOCK',
        scheduledFor: window.deferOutsideWindow ? next.toISOString() : null,
        reason: `${rule.key}: outside permitted window; rule cannot be bypassed`,
        timezoneSource: source,
        ruleKey: rule.key,
      };
    }
    if (exempt) {
      return {
        inQuietHours: true,
        action: 'ALLOW',
        scheduledFor: null,
        reason: `tenant exemption for ${rule.key} on ${channel} (set in compliance toggles)`,
        timezoneSource: source,
        ruleKey: rule.key,
      };
    }
    const next = nextWindowStart(now, tz, window.startHour);
    return {
      inQuietHours: true,
      action: window.deferOutsideWindow !== false ? 'DEFER' : 'BLOCK',
      scheduledFor: window.deferOutsideWindow !== false ? next.toISOString() : null,
      reason: `${rule.key}: deferred to next ${window.startHour}:00 (${tz})`,
      timezoneSource: source,
      ruleKey: rule.key,
    };
  }

  // ---------- Reads (used by the dashboard rule-builder) ------------------

  async listRules(): Promise<CountryRule[]> {
    return RULES;
  }

  // ---------- Tenant exemption helper -------------------------------------

  private async tenantExempt(
    tenantId: string,
    projectId: string,
    ruleKey: string,
    channel: Channel,
  ): Promise<boolean> {
    void projectId;
    const rows = await this.prisma.$queryRawUnsafe<{ metadata_json: unknown }[]>(
      `SELECT metadata_json FROM tenants WHERE id = $1::uuid LIMIT 1`,
      tenantId,
    );
    if (!rows[0]) return false;
    const meta = (rows[0].metadata_json ?? {}) as Record<string, unknown>;
    const compliance = (meta.compliance ?? {}) as Record<string, unknown>;
    const exemptions = (compliance.quietHoursExemptions ?? {}) as Record<string, string[]>;
    const list = exemptions[ruleKey] ?? [];
    return list.includes(channel) || list.includes('ALL');
  }

  // ---------- Timezone resolution -----------------------------------------

  private async resolveTimezone(
    contactId: string | undefined,
    recipientIdentifier: string,
  ): Promise<{ tz: string; source: QuietHoursDecision['timezoneSource'] }> {
    if (contactId) {
      const rows = await this.prisma.$queryRawUnsafe<{ timezone: string | null }[]>(
        `SELECT timezone FROM contacts WHERE id = $1::uuid LIMIT 1`,
        contactId,
      );
      if (rows[0]?.timezone) return { tz: rows[0].timezone, source: 'contact' };
    }
    const country = pickCountry(recipientIdentifier);
    const tz = countryDefaultTz(country);
    return { tz, source: country !== '*' ? 'country-prefix' : 'default-utc' };
  }
}

// ---------- Rule selection helpers -----------------------------------------

function pickCountry(identifier: string): string {
  if (!identifier.startsWith('+')) return '*';
  const sorted = [...COUNTRY_PREFIXES].sort((a, b) => b.prefix.length - a.prefix.length);
  return sorted.find((p) => identifier.startsWith(p.prefix))?.cc ?? '*';
}

function pickRule(country: string): CountryRule {
  return RULES.find((r) => r.countryCodes.includes(country)) ?? RULES[RULES.length - 1];
}

function countryDefaultTz(country: string): string {
  // Conservative defaults — for multi-tz countries (US, RU, BR) we
  // pick the most populous zone so the deferral err on the late side.
  const map: Record<string, string> = {
    US: 'America/New_York',
    CA: 'America/Toronto',
    GB: 'Europe/London',
    IE: 'Europe/Dublin',
    DE: 'Europe/Berlin',
    FR: 'Europe/Paris',
    ES: 'Europe/Madrid',
    IT: 'Europe/Rome',
    NL: 'Europe/Amsterdam',
    PL: 'Europe/Warsaw',
    SE: 'Europe/Stockholm',
    DK: 'Europe/Copenhagen',
    NO: 'Europe/Oslo',
    FI: 'Europe/Helsinki',
    BE: 'Europe/Brussels',
    AT: 'Europe/Vienna',
    PT: 'Europe/Lisbon',
    IN: 'Asia/Kolkata',
    JP: 'Asia/Tokyo',
    CN: 'Asia/Shanghai',
    AU: 'Australia/Sydney',
    BR: 'America/Sao_Paulo',
    MX: 'America/Mexico_City',
  };
  return map[country] ?? 'UTC';
}

function hourInTimezone(date: Date, tz: string): number {
  try {
    const fmt = new Intl.DateTimeFormat('en-US', {
      hour: 'numeric',
      hour12: false,
      timeZone: tz,
    });
    const value = fmt.formatToParts(date).find((p) => p.type === 'hour')?.value ?? '0';
    const n = Number(value);
    return n === 24 ? 0 : n;
  } catch {
    return date.getUTCHours();
  }
}

// Roll forward to the next moment when the wall-clock hour in `tz`
// equals `targetHour`. Snaps to the top of the hour for clean
// scheduling. We iterate by 15-minute steps so we don't overshoot
// across a DST boundary.
function nextWindowStart(now: Date, tz: string, targetHour: number): Date {
  for (let stepMinutes = 15; stepMinutes <= 60 * 24; stepMinutes += 15) {
    const candidate = new Date(now.getTime() + stepMinutes * 60_000);
    if (hourInTimezone(candidate, tz) === targetHour) {
      candidate.setUTCMinutes(0, 0, 0);
      return candidate;
    }
  }
  return now;
}
