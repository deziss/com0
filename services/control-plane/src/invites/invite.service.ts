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
  token: string;     // raw token — only ever returned to the issuer
  url: string;       // dashboard claim URL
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
    const member = await this.prisma.tenantMember.findUnique({
      where: { tenantId_userId: { tenantId, userId } },
    });
    if (!member) throw new NotFoundException('member not found');
    if (member.acceptedAt) {
      throw new BadRequestException('membership already accepted');
    }
    const raw = randomBytes(32).toString('base64url');
    const tokenHash = createHash('sha256').update(raw).digest('hex');
    const expiresAt = new Date(Date.now() + TOKEN_TTL_MS);
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO invite_tokens (token_hash, tenant_id, user_id, expires_at)
       VALUES ($1, $2, $3, $4)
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

  /**
   * Look up the invite by raw token + user id, validate it, and return the
   * pending TenantMember. Caller (claim controller) then sets the password
   * and flips acceptedAt + emailVerified in a transaction.
   */
  async lookup(token: string, userId: string): Promise<{
    tenantId: string;
    userId: string;
    email: string;
    fullName: string | null;
    tenantName: string;
  }> {
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const rows = await this.prisma.$queryRawUnsafe<
      Array<{ tenant_id: string; user_id: string; expires_at: Date; revoked_at: Date | null }>
    >(
      `SELECT tenant_id, user_id, expires_at, revoked_at
       FROM invite_tokens
       WHERE token_hash = $1 AND user_id = $2
       LIMIT 1`,
      tokenHash,
      userId,
    );
    const row = rows[0];
    if (!row) throw new NotFoundException('invite not found');
    if (row.revoked_at) throw new ForbiddenException('invite revoked');
    if (row.expires_at < new Date()) throw new ForbiddenException('invite expired');

    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new NotFoundException('user not found');
    const tenant = await this.prisma.tenant.findUnique({ where: { id: row.tenant_id } });
    if (!tenant) throw new NotFoundException('tenant not found');

    return {
      tenantId: row.tenant_id,
      userId: row.user_id,
      email: user.email,
      fullName: user.fullName,
      tenantName: tenant.name,
    };
  }

  async claim(token: string, userId: string, password: string, fullName?: string): Promise<{
    tenantId: string;
    userId: string;
  }> {
    const invite = await this.lookup(token, userId);
    const passwordHash = await argon2.hash(password, { type: argon2.argon2id });
    const tokenHash = createHash('sha256').update(token).digest('hex');

    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: invite.userId },
        data: {
          passwordHash,
          emailVerified: true,
          fullName: fullName ?? invite.fullName ?? undefined,
        },
      });
      await tx.tenantMember.update({
        where: { tenantId_userId: { tenantId: invite.tenantId, userId: invite.userId } },
        data: { acceptedAt: new Date() },
      });
      await tx.$executeRawUnsafe(
        `UPDATE invite_tokens SET revoked_at = NOW() WHERE token_hash = $1`,
        tokenHash,
      );
    });
    this.log.log(`invite claimed: ${invite.email} → ${invite.tenantName}`);
    return { tenantId: invite.tenantId, userId: invite.userId };
  }
}
