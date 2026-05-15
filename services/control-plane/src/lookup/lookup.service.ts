// Lookup API — phone + email validation as a service.
//
// Phone lookup answers three questions:
//
//   • Is this a valid number? (E.164 format + length per country)
//   • What's the line type? (mobile / landline / voip / toll-free)
//   • Who's the carrier + has it been ported? (HLR / MNP)
//
// Email lookup answers:
//
//   • Is this a syntactically valid address?
//   • Does the domain have an MX record? (DNS check)
//   • Is it a known disposable / role address?
//
// We cache results in Postgres for 7 days because carrier data is
// expensive (LRN dips cost real money) and customers tend to look up
// the same number repeatedly. Cached lookups are fully free.
//
// Production wires HLR/MNP via Twilio Lookup, Vonage Number Insight,
// or Telnyx Number Lookup. For dev we ship a deterministic fallback
// that just validates format so the API surface is exercised.

import { Injectable } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';

const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const DISPOSABLE_DOMAINS = new Set([
  'mailinator.com',
  '10minutemail.com',
  'guerrillamail.com',
  'tempmail.com',
  'throwawaymail.com',
  'yopmail.com',
  'getnada.com',
  'maildrop.cc',
  'sharklasers.com',
  'temp-mail.org',
]);

const ROLE_LOCAL_PARTS = new Set([
  'admin',
  'administrator',
  'support',
  'info',
  'sales',
  'contact',
  'noreply',
  'no-reply',
  'postmaster',
  'webmaster',
  'help',
  'billing',
  'abuse',
  'security',
]);

export interface PhoneLookup {
  identifier: string;
  e164: string;
  countryCode: string | null;
  countryName: string | null;
  valid: boolean;
  lineType: 'MOBILE' | 'LANDLINE' | 'VOIP' | 'TOLL_FREE' | 'UNKNOWN';
  carrier: string | null;
  ported: boolean | null;
  cached: boolean;
}

export interface EmailLookup {
  identifier: string;
  normalizedEmail: string;
  localPart: string;
  domain: string;
  valid: boolean;
  hasMx: boolean | null;
  isDisposable: boolean;
  isRole: boolean;
  cached: boolean;
}

@Injectable()
export class LookupService {
  constructor(private readonly prisma: PrismaService) {}

  async phone(tenantId: string, projectId: string, identifier: string): Promise<PhoneLookup> {
    const e164 = normalizeE164(identifier);
    const valid = isValidE164(e164);
    const cacheKey = `phone:${e164}`;

    const cached = await this.readCache(tenantId, cacheKey);
    if (cached) {
      return { ...(cached as PhoneLookup), cached: true };
    }

    const inferred = inferPhoneFromFormat(e164);
    // In production, swap this stub for a real provider call (Twilio Lookup et al).
    const result: PhoneLookup = {
      identifier,
      e164,
      countryCode: inferred.countryCode,
      countryName: inferred.countryName,
      valid,
      lineType: inferred.lineType,
      carrier: null,
      ported: null,
      cached: false,
    };

    if (valid) await this.writeCache(tenantId, projectId, cacheKey, result);
    return result;
  }

  async email(tenantId: string, projectId: string, identifier: string): Promise<EmailLookup> {
    const normalizedEmail = identifier.trim().toLowerCase();
    const at = normalizedEmail.lastIndexOf('@');
    const localPart = at > 0 ? normalizedEmail.slice(0, at) : '';
    const domain = at > 0 ? normalizedEmail.slice(at + 1) : '';
    const syntactic = isSyntacticEmail(normalizedEmail);

    const cacheKey = `email:${normalizedEmail}`;
    const cached = await this.readCache(tenantId, cacheKey);
    if (cached) {
      return { ...(cached as EmailLookup), cached: true };
    }

    const result: EmailLookup = {
      identifier,
      normalizedEmail,
      localPart,
      domain,
      valid: syntactic,
      hasMx: syntactic ? await checkMx(domain) : null,
      isDisposable: DISPOSABLE_DOMAINS.has(domain),
      isRole: ROLE_LOCAL_PARTS.has(localPart),
      cached: false,
    };

    if (syntactic) await this.writeCache(tenantId, projectId, cacheKey, result);
    return result;
  }

  async batchPhone(tenantId: string, projectId: string, identifiers: string[]): Promise<PhoneLookup[]> {
    return Promise.all(identifiers.map((id) => this.phone(tenantId, projectId, id)));
  }

  async batchEmail(tenantId: string, projectId: string, identifiers: string[]): Promise<EmailLookup[]> {
    return Promise.all(identifiers.map((id) => this.email(tenantId, projectId, id)));
  }

  private async readCache(tenantId: string, key: string): Promise<unknown | null> {
    type Row = { result_json: unknown; cached_at: Date };
    const rows = await this.prisma
      .$queryRawUnsafe<Row[]>(
        `SELECT result_json, cached_at FROM lookup_cache
         WHERE tenant_id = $1::uuid AND cache_key = $2
         LIMIT 1`,
        tenantId,
        key,
      )
      .catch(() => [] as Row[]);
    const row = rows[0];
    if (!row) return null;
    if (Date.now() - row.cached_at.getTime() > CACHE_TTL_MS) return null;
    return row.result_json;
  }

  private async writeCache(
    tenantId: string,
    projectId: string,
    key: string,
    result: unknown,
  ): Promise<void> {
    await this.prisma
      .$executeRawUnsafe(
        `INSERT INTO lookup_cache (tenant_id, project_id, cache_key, result_json, cached_at)
         VALUES ($1::uuid, $2::uuid, $3, $4::jsonb, now())
         ON CONFLICT (tenant_id, cache_key) DO UPDATE
         SET result_json = EXCLUDED.result_json,
             cached_at = EXCLUDED.cached_at,
             project_id = EXCLUDED.project_id`,
        tenantId,
        projectId,
        key,
        JSON.stringify(result),
      )
      .catch(() => {
        /* table may not exist in dev; cache is best-effort */
      });
  }
}

// ---------- Phone helpers ----------------------------------------------------

function normalizeE164(input: string): string {
  // Strip everything except digits and a leading +. If no leading +, assume
  // the input already includes a country code (E.164's defining property).
  const cleaned = input.replace(/[^\d+]/g, '');
  if (cleaned.startsWith('+')) return cleaned;
  if (cleaned.startsWith('00')) return '+' + cleaned.slice(2);
  return '+' + cleaned;
}

function isValidE164(input: string): boolean {
  // E.164: leading + then 8–15 digits.
  return /^\+\d{8,15}$/.test(input);
}

interface InferredPhone {
  countryCode: string | null;
  countryName: string | null;
  lineType: PhoneLookup['lineType'];
}

// Tiny dial-prefix → country lookup for the most common origins. Production
// uses libphonenumber, but this keeps the API exercised in dev without a
// 12 MB dep on the control-plane.
const DIAL_PREFIX: { prefix: string; iso: string; name: string }[] = [
  { prefix: '+1', iso: 'US', name: 'United States / Canada' },
  { prefix: '+44', iso: 'GB', name: 'United Kingdom' },
  { prefix: '+91', iso: 'IN', name: 'India' },
  { prefix: '+49', iso: 'DE', name: 'Germany' },
  { prefix: '+33', iso: 'FR', name: 'France' },
  { prefix: '+34', iso: 'ES', name: 'Spain' },
  { prefix: '+39', iso: 'IT', name: 'Italy' },
  { prefix: '+81', iso: 'JP', name: 'Japan' },
  { prefix: '+86', iso: 'CN', name: 'China' },
  { prefix: '+61', iso: 'AU', name: 'Australia' },
  { prefix: '+55', iso: 'BR', name: 'Brazil' },
  { prefix: '+52', iso: 'MX', name: 'Mexico' },
  { prefix: '+7', iso: 'RU', name: 'Russia / Kazakhstan' },
  { prefix: '+27', iso: 'ZA', name: 'South Africa' },
  { prefix: '+971', iso: 'AE', name: 'United Arab Emirates' },
  { prefix: '+65', iso: 'SG', name: 'Singapore' },
];

function inferPhoneFromFormat(e164: string): InferredPhone {
  // Sort by longest prefix first to handle +1 vs +1 (US/CA) correctly when
  // a future entry adds e.g. +1242 (Bahamas).
  const match = [...DIAL_PREFIX].sort((a, b) => b.prefix.length - a.prefix.length).find((p) =>
    e164.startsWith(p.prefix),
  );
  // US toll-free area codes — quick win without a full provider call.
  if (match?.iso === 'US') {
    const area = e164.slice(2, 5);
    if (['800', '833', '844', '855', '866', '877', '888'].includes(area)) {
      return { countryCode: 'US', countryName: match.name, lineType: 'TOLL_FREE' };
    }
  }
  return {
    countryCode: match?.iso ?? null,
    countryName: match?.name ?? null,
    lineType: 'UNKNOWN',
  };
}

// ---------- Email helpers ----------------------------------------------------

function isSyntacticEmail(s: string): boolean {
  // Conservative regex — we explicitly don't try to be RFC 5322 compliant here.
  // The "is it real" question is answered by the MX check + a verify send.
  return /^[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,24}$/i.test(s);
}

async function checkMx(domain: string): Promise<boolean> {
  if (!domain) return false;
  try {
    // Lazy-import dns/promises so non-Node runtimes can shim this out.
    const dns = await import('node:dns/promises');
    const records = await dns.resolveMx(domain).catch(() => []);
    return records.length > 0;
  } catch {
    return false;
  }
}
