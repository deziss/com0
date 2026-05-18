// BYOK LLM credentials — tenant-scoped, separate from project-scoped
// `provider-credentials` (which holds Twilio/SendGrid keys for channel
// dispatchers). Plan §6 calls out that enterprise customers can BYO
// their OpenAI / Anthropic / etc keys; this controller is the surface.
//
// Secrets are envelope-encrypted with the BYOK_MASTER_KEY (Fernet); we
// reveal cleartext exactly once at creation (Stripe-style) and never
// return it again. After that, only the fingerprint + last4 are visible
// in the dashboard.

import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  IsUrl,
  MaxLength,
  MinLength,
} from 'class-validator';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';
import { Audit } from '../audit/audit.interceptor.js';

const PROVIDERS = ['anthropic', 'openai', 'google', 'mistral', 'azure'] as const;
type Provider = (typeof PROVIDERS)[number];

class CreateLlmCredDto {
  @IsIn(PROVIDERS) provider!: Provider;
  @IsString() @MinLength(2) @MaxLength(120) label!: string;
  @IsString() @MinLength(8) @MaxLength(512) secret!: string;
  @IsOptional() @IsUrl({ require_tld: false }) @MaxLength(255) endpoint?: string;
}

class UpdateLlmCredDto {
  @IsOptional() @IsString() @MaxLength(120) label?: string;
  @IsOptional() @IsBoolean() enabled?: boolean;
}

// ---------------------------------------------------------------------------
// Fernet (matches the Python decrypt path in app.gateway.byok).
// We re-implement Fernet here because the Node ecosystem doesn't ship a
// canonical lib and we want zero new runtime deps for one symmetric format.
// Spec: https://github.com/fernet/spec/blob/master/Spec.md

function loadFernetKeys(): Buffer {
  const raw = process.env.BYOK_MASTER_KEY;
  if (!raw) throw new BadRequestException('BYOK_MASTER_KEY not configured on control plane');
  const key = Buffer.from(raw, 'base64url');
  if (key.length !== 32)
    throw new BadRequestException('BYOK_MASTER_KEY must decode to 32 bytes');
  return key;
}

function fernetEncrypt(plaintext: string): Buffer {
  const keys = loadFernetKeys();
  const signingKey = keys.subarray(0, 16);
  const encKey = keys.subarray(16, 32);
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-128-cbc', encKey, iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const timestamp = Buffer.alloc(8);
  timestamp.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 1000)));
  const version = Buffer.from([0x80]);
  const payload = Buffer.concat([version, timestamp, iv, ct]);
  const hmac = crypto.createHmac('sha256', signingKey).update(payload).digest();
  // Fernet stores token as urlsafe-b64 of payload||hmac. The Python
  // decrypt path expects exactly this layout.
  const token = Buffer.concat([payload, hmac]);
  return Buffer.from(token.toString('base64url'));
}

function fingerprint(secret: string): string {
  return crypto.createHash('sha256').update(secret).digest('hex').slice(0, 16);
}

function last4(secret: string): string {
  return secret.slice(-4).padStart(4, '*');
}

// ---------------------------------------------------------------------------

@ApiTags('llm-credentials')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/llm-credentials')
export class LlmCredentialsController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  @ApiOperation({
    summary:
      'List BYOK LLM credentials for the tenant. Returns metadata only — the secret is revealed once at creation.',
  })
  list(@Param('tenantId') tenantId: string) {
    return this.prisma.$queryRawUnsafe(
      `SELECT id, provider, label, key_fingerprint, key_last4, endpoint,
              enabled, created_at, rotated_at, last_used_at
       FROM tenant_llm_credentials
       WHERE tenant_id = $1::uuid AND deleted_at IS NULL
       ORDER BY provider, created_at DESC`,
      tenantId,
    );
  }

  @Post()
  @Audit('llm_credentials.create', { resourceType: 'TenantLlmCredential' })
  @ApiOperation({
    summary:
      'Register a BYOK LLM key. Any previously-enabled key for the same provider is disabled in the same transaction so routing remains unambiguous.',
  })
  async create(@Param('tenantId') tenantId: string, @Body() dto: CreateLlmCredDto) {
    const encrypted = fernetEncrypt(dto.secret);
    const fp = fingerprint(dto.secret);
    const tail = last4(dto.secret);
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(
        `UPDATE tenant_llm_credentials
         SET enabled = FALSE
         WHERE tenant_id = $1::uuid AND provider = $2
           AND enabled = TRUE AND deleted_at IS NULL`,
        tenantId, dto.provider,
      );
      const rows = await tx.$queryRawUnsafe<unknown[]>(
        `INSERT INTO tenant_llm_credentials
            (tenant_id, provider, label, encrypted_secret,
             key_fingerprint, key_last4, endpoint)
         VALUES ($1::uuid, $2, $3, $4, $5, $6, $7)
         RETURNING id, provider, label, key_fingerprint, key_last4,
                   endpoint, enabled, created_at`,
        tenantId, dto.provider, dto.label, encrypted, fp, tail, dto.endpoint ?? null,
      );
      return rows[0];
    });
  }

  @Patch(':id')
  @Audit('llm_credentials.update', { resourceType: 'TenantLlmCredential' })
  async update(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: UpdateLlmCredDto,
  ) {
    const rows = await this.prisma.$queryRawUnsafe<unknown[]>(
      `UPDATE tenant_llm_credentials
       SET label = COALESCE($3, label),
           enabled = COALESCE($4, enabled)
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND deleted_at IS NULL
       RETURNING id, provider, label, key_fingerprint, key_last4,
                 endpoint, enabled, created_at, rotated_at, last_used_at`,
      id, tenantId, dto.label ?? null, dto.enabled ?? null,
    );
    if (!rows[0]) throw new BadRequestException('credential not found');
    return rows[0];
  }

  @Delete(':id')
  @HttpCode(204)
  @Audit('llm_credentials.delete', { resourceType: 'TenantLlmCredential' })
  async remove(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    const rows = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `UPDATE tenant_llm_credentials
       SET deleted_at = now(), enabled = FALSE
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND deleted_at IS NULL
       RETURNING id`,
      id, tenantId,
    );
    if (!rows[0]) throw new BadRequestException('credential not found');
  }
}
