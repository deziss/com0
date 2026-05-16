// Webhook signing-key rotation.
//
// Rotation flow:
//
//   1. POST /webhooks/:id/secrets/rotate { overlapSeconds } →
//      generate a new secret, mark the existing one ROTATING with
//      `expires_at = now + overlapSeconds`, return both secrets.
//   2. Webhook-pump signs every outbound delivery with *all* ACTIVE +
//      ROTATING secrets, in `X-Com0-Signature: t=…,v1=sig1 v1=sig2`.
//   3. Customer migrates their verifier to the new secret at their pace.
//   4. After `overlapSeconds`, a sweeper marks expired secrets REVOKED;
//      they're no longer used to sign new deliveries but stay in the
//      table for audit + post-mortem of older payloads.
//
// During the overlap, payloads pass HMAC verification on either secret.
// This is the same pattern Stripe + GitHub use; it's load-bearing for
// security audits because "rotate without downtime" is a hard line item.

import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export interface SigningSecret {
  id: string;
  webhookId: string;
  secret: string | null;            // returned only at creation; later reads return null
  label: string | null;
  status: 'ACTIVE' | 'ROTATING' | 'REVOKED';
  activatedAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
}

@Injectable()
export class WebhookRotationService {
  constructor(private readonly prisma: PrismaService) {}

  // List secrets for a webhook (raw secret values are not returned —
  // only the metadata; the dashboard uses this to render rotation state).
  async list(tenantId: string, webhookId: string): Promise<SigningSecret[]> {
    await this.assertWebhook(tenantId, webhookId);
    type Row = {
      id: string;
      webhook_id: string;
      label: string | null;
      status: SigningSecret['status'];
      activated_at: Date;
      expires_at: Date | null;
      revoked_at: Date | null;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id, webhook_id, label, status, activated_at, expires_at, revoked_at
       FROM webhook_signing_secrets
       WHERE webhook_id = $1::uuid
       ORDER BY activated_at DESC`,
      webhookId,
    );
    return rows.map((r) => ({
      id: r.id,
      webhookId: r.webhook_id,
      secret: null,
      label: r.label,
      status: r.status,
      activatedAt: r.activated_at.toISOString(),
      expiresAt: r.expires_at?.toISOString() ?? null,
      revokedAt: r.revoked_at?.toISOString() ?? null,
    }));
  }

  // Begin rotation: a new secret is created ACTIVE, and the previous
  // ACTIVE secrets are flipped to ROTATING with `expires_at = now + overlap`.
  // The new secret is returned exactly once.
  async rotate(
    tenantId: string,
    webhookId: string,
    overlapSeconds = 60 * 60 * 24,
  ): Promise<SigningSecret> {
    if (overlapSeconds < 60 || overlapSeconds > 60 * 60 * 24 * 30) {
      throw new BadRequestException('overlapSeconds must be between 60 and 2592000 (30d)');
    }
    await this.assertWebhook(tenantId, webhookId);

    const newSecret = `whsec_${crypto.randomBytes(32).toString('base64url')}`;
    const id = crypto.randomUUID();

    await this.prisma.$transaction([
      this.prisma.$executeRawUnsafe(
        `UPDATE webhook_signing_secrets
         SET status = 'ROTATING',
             expires_at = now() + ($1 || ' seconds')::interval
         WHERE webhook_id = $2::uuid AND status = 'ACTIVE'`,
        overlapSeconds,
        webhookId,
      ),
      this.prisma.$executeRawUnsafe(
        `INSERT INTO webhook_signing_secrets (id, webhook_id, secret, label, status)
         VALUES ($1::uuid, $2::uuid, $3, $4, 'ACTIVE')`,
        id,
        webhookId,
        newSecret,
        `rotated ${new Date().toISOString().slice(0, 10)}`,
      ),
      // Mirror the new secret onto the webhook row so existing pumps
      // that read `signing_secret` directly keep working.
      this.prisma.$executeRawUnsafe(
        `UPDATE webhooks SET "signingSecret" = $1 WHERE id = $2::uuid`,
        newSecret,
        webhookId,
      ),
    ]);

    return {
      id,
      webhookId,
      secret: newSecret,
      label: null,
      status: 'ACTIVE',
      activatedAt: new Date().toISOString(),
      expiresAt: null,
      revokedAt: null,
    };
  }

  // Force-revoke: end an in-progress rotation early (or invalidate a
  // leaked secret). Once revoked, the pump no longer signs with this
  // secret and customer endpoints verifying against it will start to fail.
  async revoke(tenantId: string, webhookId: string, secretId: string): Promise<SigningSecret> {
    await this.assertWebhook(tenantId, webhookId);
    await this.prisma.$executeRawUnsafe(
      `UPDATE webhook_signing_secrets
       SET status = 'REVOKED', revoked_at = now()
       WHERE id = $1::uuid AND webhook_id = $2::uuid`,
      secretId,
      webhookId,
    );
    const all = await this.list(tenantId, webhookId);
    const found = all.find((s) => s.id === secretId);
    if (!found) throw new NotFoundException('signing secret not found');
    return found;
  }

  // Used by the webhook-pump on every outbound delivery: returns every
  // currently-signing secret (ACTIVE + ROTATING). The pump signs the
  // payload once per secret and concatenates as `t=…,v1=sigA v1=sigB`.
  async listSigningSecrets(webhookId: string): Promise<{ id: string; secret: string }[]> {
    type Row = { id: string; secret: string };
    return this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id, secret FROM webhook_signing_secrets
       WHERE webhook_id = $1::uuid
         AND status IN ('ACTIVE','ROTATING')
         AND (expires_at IS NULL OR expires_at > now())`,
      webhookId,
    );
  }

  // Sweeper job target: flip rotating secrets past their overlap window
  // to REVOKED. Called from the rotation cron every minute.
  async sweepExpired(): Promise<{ revoked: number }> {
    const result = await this.prisma.$executeRawUnsafe<number>(
      `UPDATE webhook_signing_secrets
       SET status = 'REVOKED', revoked_at = now()
       WHERE status = 'ROTATING' AND expires_at <= now()`,
    );
    return { revoked: typeof result === 'number' ? result : 0 };
  }

  // Compute the X-Com0-Signature header value the dashboard shows on the
  // "Verify your endpoint" docs section. Same shape Stripe ships:
  //
  //   t=<unix>,v1=<hex_hmac_sha256( "<unix>.<body>" , secret )>
  //
  // If multiple secrets are active, multiple v1 entries appear separated
  // by spaces; receivers accept the request when *any* of them verify.
  static signPayload(secrets: { secret: string }[], body: string, timestamp = Math.floor(Date.now() / 1000)): string {
    const parts = secrets.map((s) =>
      'v1=' +
      crypto.createHmac('sha256', s.secret).update(`${timestamp}.${body}`).digest('hex'),
    );
    return `t=${timestamp},${parts.join(' ')}`;
  }

  private async assertWebhook(tenantId: string, webhookId: string): Promise<void> {
    const rows = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM webhooks WHERE id = $1::uuid AND tenant_id = $2::uuid LIMIT 1`,
      webhookId, tenantId,
    );
    if (!rows[0]) throw new NotFoundException('webhook not found');
  }
}
