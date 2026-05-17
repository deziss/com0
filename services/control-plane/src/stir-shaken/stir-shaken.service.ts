import { Injectable, NotFoundException, BadRequestException, ConflictException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';
import { Audit } from '../audit/audit.interceptor.js';

@Injectable()
export class StirShakenService {
  constructor(private readonly prisma: PrismaService) {}

  // ── Certificates ──────────────────────────────────────────────────────────

  async listCertificates(tenantId: string, numberId?: string) {
    return this.prisma.$queryRawUnsafe<any[]>(
      `SELECT id, number_id, attestation_level, provider, status,
              issued_at, expires_at, revoked_at, revocation_reason, created_at
         FROM stir_shaken_certificates
        WHERE tenant_id = $1
          AND ($2::uuid IS NULL OR number_id = $2::uuid)
        ORDER BY created_at DESC`,
      tenantId, numberId ?? null,
    );
  }

  async requestCertificate(tenantId: string, input: {
    numberId: string;
    attestationLevel: 'A' | 'B' | 'C';
    provider?: string;
    originationId?: string;
  }) {
    const active = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT id FROM stir_shaken_certificates
        WHERE number_id = $1 AND status = 'ACTIVE'`,
      input.numberId,
    );
    if (active.length) throw new ConflictException('An active certificate already exists for this number');

    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `INSERT INTO stir_shaken_certificates
         (tenant_id, number_id, attestation_level, provider, origination_id, status)
       VALUES ($1,$2,$3,$4,$5,'PENDING')
       RETURNING *`,
      tenantId, input.numberId, input.attestationLevel,
      input.provider ?? 'TRANSNEXUS', input.originationId ?? null,
    );
    return row;
  }

  @Audit('STIR_SHAKEN_CERT_ACTIVATE', { resourceType: 'STIR_SHAKEN_CERT' })
  async activateCertificate(id: string, input: {
    certUrl: string; certFingerprint: string; expiresAt: Date;
  }) {
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `UPDATE stir_shaken_certificates
          SET status = 'ACTIVE', cert_url = $2, cert_fingerprint = $3,
              issued_at = now(), expires_at = $4, updated_at = now()
        WHERE id = $1 AND status = 'PENDING'
        RETURNING *`,
      id, input.certUrl, input.certFingerprint, input.expiresAt,
    );
    if (!row) throw new NotFoundException('Certificate not found or not in PENDING state');
    return row;
  }

  @Audit('STIR_SHAKEN_CERT_REVOKE', { resourceType: 'STIR_SHAKEN_CERT' })
  async revokeCertificate(id: string, reason: string) {
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `UPDATE stir_shaken_certificates
          SET status = 'REVOKED', revoked_at = now(),
              revocation_reason = $2, updated_at = now()
        WHERE id = $1 AND status = 'ACTIVE'
        RETURNING id, status`,
      id, reason,
    );
    if (!row) throw new NotFoundException('Certificate not found or not active');
    return row;
  }

  async sweepExpiredCertificates() {
    const result = await this.prisma.$executeRawUnsafe(
      `UPDATE stir_shaken_certificates
          SET status = 'EXPIRED', updated_at = now()
        WHERE status = 'ACTIVE' AND expires_at < now()`,
    );
    return { updated: result };
  }

  // ── Token audit log ───────────────────────────────────────────────────────

  async logToken(tenantId: string, input: {
    messageId?: string; callId?: string; fromNumber: string;
    toNumber: string; attestation: 'A' | 'B' | 'C'; rawToken: string;
  }) {
    const tokenHash = crypto.createHash('sha256').update(input.rawToken).digest('hex');
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO stir_shaken_token_log
         (tenant_id, message_id, call_id, from_number, to_number, attestation, token_hash)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      tenantId, input.messageId ?? null, input.callId ?? null,
      input.fromNumber, input.toNumber, input.attestation, tokenHash,
    );
  }

  async tokenLogStats(tenantId: string, from: Date, to: Date) {
    return this.prisma.$queryRawUnsafe<any[]>(
      `SELECT attestation, COUNT(*) AS count
         FROM stir_shaken_token_log
        WHERE tenant_id = $1 AND created_at BETWEEN $2 AND $3
        GROUP BY attestation ORDER BY attestation`,
      tenantId, from, to,
    );
  }

  // ── CNAM ──────────────────────────────────────────────────────────────────

  async listCnam(tenantId: string) {
    return this.prisma.$queryRawUnsafe<any[]>(
      `SELECT * FROM cnam_registrations WHERE tenant_id = $1 ORDER BY created_at DESC`,
      tenantId,
    );
  }

  @Audit('CNAM_REGISTER', { resourceType: 'CNAM' })
  async registerCnam(tenantId: string, input: {
    numberId: string; displayName: string; provider?: string;
  }) {
    if (input.displayName.length > 15) {
      throw new BadRequestException('CNAM display name must be 15 characters or fewer');
    }
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `INSERT INTO cnam_registrations (tenant_id, number_id, display_name, provider)
       VALUES ($1,$2,$3,$4) RETURNING *`,
      tenantId, input.numberId, input.displayName, input.provider ?? 'TRANSNEXUS',
    );
    return row;
  }

  async updateCnamStatus(id: string, status: string, reason?: string) {
    const ALLOWED = ['PENDING', 'ACTIVE', 'REJECTED', 'CANCELLED'];
    if (!ALLOWED.includes(status)) throw new BadRequestException(`Invalid status: ${status}`);
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `UPDATE cnam_registrations
          SET status = $2,
              activated_at    = CASE WHEN $2 = 'ACTIVE'   THEN now() ELSE activated_at END,
              submitted_at    = CASE WHEN $2 = 'PENDING'  THEN now() ELSE submitted_at END,
              rejection_reason = COALESCE($3, rejection_reason),
              updated_at = now()
        WHERE id = $1 RETURNING *`,
      id, status, reason ?? null,
    );
    if (!row) throw new NotFoundException('CNAM registration not found');
    return row;
  }

  // ── Robocall mitigation ───────────────────────────────────────────────────

  async listRobocallRegistrations(tenantId: string) {
    return this.prisma.$queryRawUnsafe<any[]>(
      `SELECT id, company_name, fcc_filer_id, status, certified_at, expires_at, created_at
         FROM robocall_mitigation_registrations
        WHERE tenant_id = $1 ORDER BY created_at DESC`,
      tenantId,
    );
  }

  @Audit('ROBOCALL_MITIGATION_REGISTER', { resourceType: 'ROBOCALL_MITIGATION' })
  async registerRobocallMitigation(tenantId: string, input: {
    companyName: string; fccFilerId?: string;
    mitigationProgram: string; certificationText: string;
  }) {
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `INSERT INTO robocall_mitigation_registrations
         (tenant_id, company_name, fcc_filer_id, mitigation_program, certification_text,
          status, certified_at, expires_at)
       VALUES ($1,$2,$3,$4,$5,'CERTIFIED',now(),now() + interval '1 year')
       RETURNING *`,
      tenantId, input.companyName, input.fccFilerId ?? null,
      input.mitigationProgram, input.certificationText,
    );
    return row;
  }
}
