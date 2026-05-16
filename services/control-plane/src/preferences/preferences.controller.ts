// Preference Center — the hosted page recipients land on from email
// unsubscribe links, SMS STOP-reply confirmations, and one-tap "manage
// preferences" links inside notifications.
//
// Authentication is via a short-lived signed token rather than a JWT —
// recipients aren't tenants, so they can't sign in. The token encodes
// (tenant, project, contact, exp) and is signed with the project
// preference-secret. The same token gates both GET (load) and POST
// (save), so a leaked token is read+write but expires quickly.
//
// All endpoints here are intentionally public (no AuthGuard) but they
// do not return PII beyond what's needed to render the form (the
// contact's email/phone, current consent flags, and the project's
// branding). Anything richer would defeat the privacy point.

import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Post,
  Query,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import * as crypto from 'node:crypto';
import { IsBoolean, IsOptional, IsString } from 'class-validator';
import { PrismaService } from '../common/prisma.service.js';

const PREFERENCE_TOKEN_SECRET =
  process.env.PREFERENCE_TOKEN_SECRET ?? 'dev-preference-secret';

interface TokenClaims {
  t: string;     // tenantId
  p: string;     // projectId
  c: string;     // contactId
  exp: number;   // unix seconds
}

class SaveDto {
  @IsString() token!: string;
  @IsOptional() @IsBoolean() consentEmail?: boolean;
  @IsOptional() @IsBoolean() consentSms?: boolean;
  @IsOptional() @IsBoolean() consentWhatsapp?: boolean;
  @IsOptional() @IsBoolean() consentPush?: boolean;
  @IsOptional() @IsBoolean() consentVoice?: boolean;
  @IsOptional() @IsString() optOutReason?: string;
}

@ApiTags('preferences')
@Controller('preferences')
export class PreferencesController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  @ApiOperation({
    summary:
      'Load the preference center for a recipient via a signed token. Returns enough ' +
      'info to render the form (project name, branded logo, masked identifier, current ' +
      'consent flags) without exposing other recipients.',
  })
  async load(@Query('token') token: string) {
    const claims = verifyToken(token);
    type ContactRow = {
      id: string; email: string | null; phone_e164: string | null;
      unsubscribed: boolean; attributes: unknown;
    };
    type ProjectRow = { id: string; name: string; slug: string; branding_json: unknown };
    const [contactRows, projectRows] = await Promise.all([
      this.prisma.$queryRawUnsafe<ContactRow[]>(
        `SELECT id, email, phone_e164, unsubscribed, attributes FROM contacts
         WHERE id = $1::uuid AND tenant_id = $2::uuid AND project_id = $3::uuid LIMIT 1`,
        claims.c, claims.t, claims.p,
      ),
      this.prisma.$queryRawUnsafe<ProjectRow[]>(
        `SELECT id, name, slug, branding_json FROM projects WHERE id = $1::uuid LIMIT 1`,
        claims.p,
      ),
    ]);
    const contact = contactRows[0];
    const project = projectRows[0];
    if (!contact || !project) {
      throw new BadRequestException('preference link is invalid or has expired');
    }
    // Per-channel consent lives in the contact's `attributes` JSONB
    // (no dedicated consent_* columns on the contacts table).
    const attrs = (contact.attributes ?? {}) as Record<string, unknown>;
    const consents = (attrs.consents ?? {}) as Record<string, boolean>;
    const def = !contact.unsubscribed;
    return {
      project: {
        name: project.name,
        slug: project.slug,
        branding: project.branding_json ?? null,
      },
      contact: {
        id: contact.id,
        emailMasked: contact.email ? maskEmail(contact.email) : null,
        phoneMasked: contact.phone_e164 ? maskPhone(contact.phone_e164) : null,
        consentEmail:    consents.email    ?? def,
        consentSms:      consents.sms      ?? def,
        consentWhatsapp: consents.whatsapp ?? def,
        consentPush:     consents.push     ?? def,
        consentVoice:    consents.voice    ?? def,
      },
      expiresAt: new Date(claims.exp * 1000).toISOString(),
    };
  }

  @Post()
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Save the recipient\'s consent flags. Updates the Contact row + writes a ' +
      'suppression entry per channel that is being turned OFF, so dispatchers refuse ' +
      'new sends without a separate Redis lookup.',
  })
  async save(@Body() dto: SaveDto) {
    const claims = verifyToken(dto.token);
    const contactRows = await this.prisma.$queryRawUnsafe<{ email: string | null; phone_e164: string | null; attributes: unknown }[]>(
      `SELECT email, phone_e164, attributes FROM contacts
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND project_id = $3::uuid LIMIT 1`,
      claims.c, claims.t, claims.p,
    );
    const contact = contactRows[0];
    if (!contact) throw new BadRequestException('preference link is invalid or has expired');

    const prevAttrs = (contact.attributes ?? {}) as Record<string, unknown>;
    const prevConsents = (prevAttrs.consents ?? {}) as Record<string, boolean>;
    const nextConsents = { ...prevConsents };
    if (dto.consentEmail !== undefined)    nextConsents.email    = dto.consentEmail;
    if (dto.consentSms !== undefined)      nextConsents.sms      = dto.consentSms;
    if (dto.consentWhatsapp !== undefined) nextConsents.whatsapp = dto.consentWhatsapp;
    if (dto.consentPush !== undefined)     nextConsents.push     = dto.consentPush;
    if (dto.consentVoice !== undefined)    nextConsents.voice    = dto.consentVoice;
    const nextAttrs = {
      ...prevAttrs,
      consents: nextConsents,
      ...(dto.optOutReason ? { optOutReason: dto.optOutReason } : {}),
    };
    const anyOff = Object.values(nextConsents).some((v) => v === false);

    await this.prisma.$executeRawUnsafe(
      `UPDATE contacts SET attributes = $2::jsonb,
         unsubscribed = $3,
         unsubscribed_at = CASE WHEN $3 THEN COALESCE(unsubscribed_at, now()) ELSE NULL END,
         updated_at = now()
       WHERE id = $1::uuid`,
      claims.c,
      JSON.stringify(nextAttrs),
      anyOff,
    );

    // Reflect any "off" toggles in the suppression list so dispatchers
    // refuse without re-checking consent on every send.
    const turnedOff: { channel: 'EMAIL' | 'SMS' | 'WHATSAPP' | 'PUSH' | 'VOICE'; identifier: string | null }[] = [];
    if (dto.consentEmail === false)    turnedOff.push({ channel: 'EMAIL',    identifier: contact.email });
    if (dto.consentSms === false)      turnedOff.push({ channel: 'SMS',      identifier: contact.phone_e164 });
    if (dto.consentWhatsapp === false) turnedOff.push({ channel: 'WHATSAPP', identifier: contact.phone_e164 });
    if (dto.consentVoice === false)    turnedOff.push({ channel: 'VOICE',    identifier: contact.phone_e164 });

    for (const x of turnedOff) {
      if (!x.identifier) continue;
      await this.prisma.$executeRawUnsafe(
        `INSERT INTO suppression_entries
           (tenant_id, project_id, channel, identifier, reason, metadata_json)
         VALUES ($1::uuid, $2::uuid, $3, $4, 'OPT_OUT', $5::jsonb)
         ON CONFLICT (tenant_id, project_id, channel, lower(identifier))
           WHERE removed_at IS NULL
         DO UPDATE SET reason = 'OPT_OUT', updated_at = now()`,
        claims.t,
        claims.p,
        x.channel,
        x.identifier,
        JSON.stringify({ source: 'preference-center', reason: dto.optOutReason ?? null }),
      );
    }

    return { ok: true };
  }
}

// ---------- Token issuance helpers (used by the Message dispatcher) ----------

export function issuePreferenceToken(
  tenantId: string,
  projectId: string,
  contactId: string,
  ttlSeconds = 60 * 60 * 24 * 30,                // 30 days; recipients sit on emails
): string {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const claims: TokenClaims = { t: tenantId, p: projectId, c: contactId, exp };
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const sig = crypto
    .createHmac('sha256', PREFERENCE_TOKEN_SECRET)
    .update(payload)
    .digest('base64url');
  return `${payload}.${sig}`;
}

function verifyToken(token: string): TokenClaims {
  if (!token || typeof token !== 'string' || !token.includes('.')) {
    throw new BadRequestException('missing token');
  }
  const [payload, sig] = token.split('.');
  const expected = crypto
    .createHmac('sha256', PREFERENCE_TOKEN_SECRET)
    .update(payload)
    .digest('base64url');
  if (
    expected.length !== sig.length ||
    !crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(sig))
  ) {
    throw new BadRequestException('preference link signature is invalid');
  }
  let claims: TokenClaims;
  try {
    claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    throw new BadRequestException('preference link is malformed');
  }
  if (!claims.t || !claims.p || !claims.c || !claims.exp) {
    throw new BadRequestException('preference link is malformed');
  }
  if (claims.exp * 1000 < Date.now()) {
    throw new BadRequestException('preference link has expired');
  }
  return claims;
}

function maskEmail(email: string): string {
  const at = email.indexOf('@');
  if (at <= 1) return email;
  const local = email.slice(0, at);
  const masked = local[0] + '*'.repeat(Math.max(1, local.length - 2)) + local.slice(-1);
  return masked + email.slice(at);
}

function maskPhone(phone: string): string {
  if (phone.length < 6) return phone;
  return phone.slice(0, 3) + '*'.repeat(phone.length - 5) + phone.slice(-2);
}
