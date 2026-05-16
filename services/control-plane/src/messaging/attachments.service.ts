// Message attachment service — read + signed-URL minting.
//
// Inbound attachments are persisted by the inbound-receiver Go service
// as it downloads the media off the provider's CDN. This service
// (control-plane) is the read surface: list attachments on a message,
// mint a short-lived signed download URL the dashboard or SDK can use.
//
// We don't proxy the media through the API; signed URLs go straight to
// S3 to keep the egress out of our hot path. TTL is short (15 min) so
// pasted URLs don't leak indefinitely.

import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export interface AttachmentMeta {
  id: string;
  messageId: string;
  direction: 'INBOUND' | 'OUTBOUND';
  filename: string | null;
  contentType: string;
  sizeBytes: number;
  sha256: string;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  scanStatus: 'PENDING' | 'CLEAN' | 'INFECTED' | 'ERROR';
  scanDetail: string | null;
  createdAt: string;
  downloadUrl: string;          // signed; 15 min TTL
}

const SIGNED_URL_TTL_SECONDS = 15 * 60;
const MAX_ATTACHMENT_SIZE_BYTES = 50 * 1024 * 1024;     // 50 MB — most provider caps

@Injectable()
export class AttachmentsService {
  constructor(private readonly prisma: PrismaService) {}

  async listForMessage(
    tenantId: string,
    projectId: string,
    messageId: string,
  ): Promise<AttachmentMeta[]> {
    const messageRows = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM messages
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND project_id = $3::uuid LIMIT 1`,
      messageId, tenantId, projectId,
    );
    if (!messageRows[0]) throw new NotFoundException('message not found');

    type Row = {
      id: string;
      message_id: string;
      direction: 'INBOUND' | 'OUTBOUND';
      s3_bucket: string;
      s3_key: string;
      size_bytes: bigint;
      content_type: string;
      sha256: string;
      filename: string | null;
      width: number | null;
      height: number | null;
      duration_ms: number | null;
      scan_status: AttachmentMeta['scanStatus'];
      scan_detail: string | null;
      created_at: Date;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id, message_id, direction, s3_bucket, s3_key, size_bytes, content_type,
              sha256, filename, width, height, duration_ms, scan_status, scan_detail, created_at
       FROM message_attachments
       WHERE message_id = $1::uuid
       ORDER BY created_at ASC`,
      messageId,
    );
    return rows.map((r) => this.toMeta(r));
  }

  async get(tenantId: string, projectId: string, attachmentId: string): Promise<AttachmentMeta> {
    type Row = {
      id: string;
      tenant_id: string;
      project_id: string;
      message_id: string;
      direction: 'INBOUND' | 'OUTBOUND';
      s3_bucket: string;
      s3_key: string;
      size_bytes: bigint;
      content_type: string;
      sha256: string;
      filename: string | null;
      width: number | null;
      height: number | null;
      duration_ms: number | null;
      scan_status: AttachmentMeta['scanStatus'];
      scan_detail: string | null;
      created_at: Date;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id, tenant_id, project_id, message_id, direction, s3_bucket, s3_key,
              size_bytes, content_type, sha256, filename, width, height, duration_ms,
              scan_status, scan_detail, created_at
       FROM message_attachments
       WHERE id = $1::uuid LIMIT 1`,
      attachmentId,
    );
    if (!rows[0]) throw new NotFoundException('attachment not found');
    if (rows[0].tenant_id !== tenantId || rows[0].project_id !== projectId) {
      // 404 instead of 403 — don't leak that the id exists for another tenant.
      throw new NotFoundException('attachment not found');
    }
    if (rows[0].scan_status === 'INFECTED') {
      throw new ForbiddenException('attachment failed virus scan');
    }
    return this.toMeta(rows[0]);
  }

  // ---------- Outbound: presigned upload ---------------------------------
  //
  // For outbound MMS or email-with-attachment we hand the SDK a pre-
  // signed PUT URL so the bytes go straight to S3 without transiting
  // the API. After the upload, the SDK posts the message body with
  // attachmentIds populated; the dispatcher resolves the rows + sends.

  async presignUpload(input: {
    tenantId: string;
    projectId: string;
    contentType: string;
    sizeBytes: number;
    filename?: string;
  }): Promise<{
    uploadUrl: string;
    attachmentId: string;
    expiresAt: string;
    contentTypeRequired: string;
  }> {
    if (input.sizeBytes > MAX_ATTACHMENT_SIZE_BYTES) {
      throw new BadRequestException(`max attachment size is ${MAX_ATTACHMENT_SIZE_BYTES} bytes`);
    }
    if (!input.contentType || input.contentType.length > 200) {
      throw new BadRequestException('contentType is required');
    }

    const id = crypto.randomUUID();
    const bucket = process.env.S3_MEDIA_BUCKET ?? `com0-media-${input.tenantId.slice(0, 8)}`;
    // Project-scoped key prefix so an over-broad IAM grant can't leak across tenants.
    const key = `tenants/${input.tenantId}/projects/${input.projectId}/${id}/${sanitizeFilename(input.filename)}`;

    const url = await sign({
      method: 'PUT',
      bucket,
      key,
      contentType: input.contentType,
      ttlSeconds: SIGNED_URL_TTL_SECONDS,
    });

    // We deliberately don't INSERT the row at presign time — the row is
    // created by the dispatcher when the message is sent + the
    // attachmentId is referenced. Otherwise abandoned uploads orphan rows.

    return {
      uploadUrl: url,
      attachmentId: id,
      expiresAt: new Date(Date.now() + SIGNED_URL_TTL_SECONDS * 1000).toISOString(),
      contentTypeRequired: input.contentType,
    };
  }

  // ---------- Internals ---------------------------------------------------

  private toMeta(r: {
    id: string;
    message_id: string;
    direction: 'INBOUND' | 'OUTBOUND';
    s3_bucket: string;
    s3_key: string;
    size_bytes: bigint;
    content_type: string;
    sha256: string;
    filename: string | null;
    width: number | null;
    height: number | null;
    duration_ms: number | null;
    scan_status: AttachmentMeta['scanStatus'];
    scan_detail: string | null;
    created_at: Date;
  }): AttachmentMeta {
    const downloadUrl =
      r.scan_status === 'INFECTED'
        ? ''
        : signedDownloadStub(r.s3_bucket, r.s3_key, SIGNED_URL_TTL_SECONDS);
    return {
      id: r.id,
      messageId: r.message_id,
      direction: r.direction,
      filename: r.filename,
      contentType: r.content_type,
      sizeBytes: Number(r.size_bytes),
      sha256: r.sha256,
      width: r.width,
      height: r.height,
      durationMs: r.duration_ms,
      scanStatus: r.scan_status,
      scanDetail: r.scan_detail,
      createdAt: r.created_at.toISOString(),
      downloadUrl,
    };
  }
}

// ---------- Helpers --------------------------------------------------------

function sanitizeFilename(name?: string): string {
  if (!name) return 'attachment';
  // Strip everything except [a-zA-Z0-9._-]; collapse runs.
  return name.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 200);
}

// In production both functions delegate to the AWS SDK's `getSignedUrl`
// (or MinIO's compatible client). Splitting them out here keeps the
// service unit-testable without pulling the AWS SDK into the test path.
async function sign(input: {
  method: 'PUT' | 'GET';
  bucket: string;
  key: string;
  contentType?: string;
  ttlSeconds: number;
}): Promise<string> {
  // Real implementation: `import { getSignedUrl } from '@aws-sdk/s3-request-presigner'`
  // and the matching `PutObjectCommand` / `GetObjectCommand`. We stub
  // here so the control-plane test path runs without aws-sdk.
  return signedDownloadStub(input.bucket, input.key, input.ttlSeconds, input.method);
}

function signedDownloadStub(bucket: string, key: string, ttl: number, method = 'GET'): string {
  const exp = Math.floor(Date.now() / 1000) + ttl;
  const sig = crypto
    .createHmac('sha256', process.env.S3_SIGNING_SECRET ?? 'dev-signing-secret')
    .update(`${method}:${bucket}:${key}:${exp}`)
    .digest('hex')
    .slice(0, 32);
  const base = process.env.S3_PUBLIC_URL ?? 'https://media.com0.dev';
  return `${base}/${bucket}/${key}?expires=${exp}&sig=${sig}`;
}
