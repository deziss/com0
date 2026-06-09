// Invite token issue + claim.
//
// Tokens are random 32-byte values stored hashed (sha256-hex) on a small
// `invite_tokens` table. We don't put them in the User row or Member row
// to keep the chain auditable + revocable independently. Bias toward
// short-lived tokens — 7 days is plenty for everyone except enterprise
// admins who claim on a schedule (they get a manual re-issue).
//
// Schema for the storage table is supplied as a side-migration alongside
// this service (see _seed_invite_tokens.sql) — keeping the Prisma schema
// stable across the few tables that don't need typed access.

import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as argon2 from 'argon2';
import { createHash, randomBytes } from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

const TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface IssuedInvite {
  token: string;   // raw token — only ever returned to the issuer
  url: string;     // dashboard claim URL
  expiresAt: Date;
}

@Injectable()
export class InviteService {
  private readonly log = new Logger(InviteService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly cfg: ConfigService,
  ) {}

  async issueForMember(tenantId: string, userId: string): Promise<IssuedInvite> {
    const [member] = await this.prisma.$queryRawUnsafe<
      { id: string; accepted_at: Date | null }[]
    >(
      `SELECT id, accepted_at FROM tenant_members WHERE tenant_id = $1::uuid AND user_id = $2::uuid`,
      tenantId,
      userId,
    );
    if (!member) throw new NotFoundException('member not found');
    if (member.accepted_at) throw new BadRequestException('membership already accepted');

    const raw = randomBytes(32).toString('base64url');
    const tokenHash = createHash('sha256').update(raw).digest('hex');
    const expiresAt = new Date(Date.now() + TOKEN_TTL_MS);
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO invite_tokens (token_hash, tenant_id, user_id, expires_at)
       VALUES ($1, $2::uuid, $3::uuid, $4)
       ON CONFLICT (tenant_id, user_id) DO UPDATE
         SET token_hash = EXCLUDED.token_hash,
             expires_at = EXCLUDED.expires_at,
             revoked_at = NULL`,
      tokenHash,
      tenantId,
      userId,
      expiresAt,
    );
    const dashboard = this.cfg.get<string>('DASHBOARD_URL') ?? 'http://localhost:3001';
    return {
      token: raw,
      url: `${dashboard}/invite/claim?t=${raw}&u=${userId}`,
      expiresAt,
    };
  }

  async lookup(token: string, userId: string): Promise<{
    tenantId: string;
    userId: string;
    email: string;
    fullName: string | null;
    tenantName: string;
  }> {
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const [inv] = await this.prisma.$queryRawUnsafe<
      Array<{
        tenant_id: string;
        user_id: string;
        expires_at: Date;
        revoked_at: Date | null;
        email: string;
        full_name: string | null;
        tenant_name: string;
      }>
    >(
      `SELECT it.tenant_id, it.user_id, it.expires_at, it.revoked_at,
              u.email, u.full_name, t.name AS tenant_name
       FROM invite_tokens it
       JOIN users u   ON u.id = it.user_id
       JOIN tenants t ON t.id = it.tenant_id
       WHERE it.token_hash = $1 AND it.user_id = $2::uuid
       LIMIT 1`,
      tokenHash,
      userId,
    );
    if (!inv) throw new NotFoundException('invite not found');
    if (inv.revoked_at) throw new ForbiddenException('invite revoked');
    if (inv.expires_at < new Date()) throw new ForbiddenException('invite expired');

    return {
      tenantId: inv.tenant_id,
      userId: inv.user_id,
      email: inv.email,
      fullName: inv.full_name,
      tenantName: inv.tenant_name,
    };
  }

  async claim(
    token: string,
    userId: string,
    password: string,
    fullName?: string,
  ): Promise<{ tenantId: string; userId: string }> {
    const invite = await this.lookup(token, userId);
    const passwordHash = await argon2.hash(password, { type: argon2.argon2id });
    const tokenHash = createHash('sha256').update(token).digest('hex');

    await this.prisma.$executeRawUnsafe(
      `UPDATE users
       SET password_hash  = $2,
           email_verified = TRUE,
           full_name      = COALESCE($3, full_name),
           updated_at     = now()
       WHERE id = $1::uuid`,
      invite.userId,
      passwordHash,
      fullName ?? null,
    );
    await this.prisma.$executeRawUnsafe(
      `UPDATE tenant_members SET accepted_at = now(), updated_at = now()
       WHERE tenant_id = $1::uuid AND user_id = $2::uuid`,
      invite.tenantId,
      invite.userId,
    );
    await this.prisma.$executeRawUnsafe(
      `UPDATE invite_tokens SET revoked_at = now() WHERE token_hash = $1`,
      tokenHash,
    );

    this.log.log(`invite claimed: ${invite.email} → ${invite.tenantName}`);
    return { tenantId: invite.tenantId, userId: invite.userId };
  }
}
