// Number porting — port-in (TO us) + port-out (FROM us) lifecycle.
//
// Both directions are state-machine driven. We never advance status
// silently from prod traffic; every transition is explicit (admin action
// or upstream webhook) and writes a row to number_port_events for the
// compliance trail.
//
// Port-out specifically: an FCC rule prohibits us from rejecting a
// port-out for non-payment. We will refuse to wire in *administrative*
// reasons to reject; the only legitimate reject is identity-verification
// failure on the LOA. The compliance audit looks for unjustified rejects
// here.
//
// Active-port invariant: at most ONE active port per phone number across
// the platform. Enforced by the partial unique index on (phone_number)
// WHERE status IN active states.

import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type PortDirection = 'PORT_IN' | 'PORT_OUT';
export type PortStatus =
  | 'DRAFT' | 'SUBMITTED' | 'PENDING_DOCS' | 'FOC_GRANTED'
  | 'COMPLETED' | 'REJECTED' | 'CANCELED' | 'EXCEPTION';

const ACTIVE_STATUSES: PortStatus[] = ['SUBMITTED', 'PENDING_DOCS', 'FOC_GRANTED'];

// Allowed transitions (rejected/canceled/completed are terminal).
const ALLOWED_TRANSITIONS: Record<PortStatus, PortStatus[]> = {
  DRAFT:         ['SUBMITTED', 'CANCELED'],
  SUBMITTED:     ['PENDING_DOCS', 'FOC_GRANTED', 'REJECTED', 'EXCEPTION', 'CANCELED'],
  PENDING_DOCS:  ['SUBMITTED', 'REJECTED', 'CANCELED', 'EXCEPTION'],
  FOC_GRANTED:   ['COMPLETED', 'EXCEPTION', 'CANCELED'],
  COMPLETED:     [],
  REJECTED:      ['SUBMITTED'],
  CANCELED:      [],
  EXCEPTION:     ['SUBMITTED', 'PENDING_DOCS', 'CANCELED'],
};

export interface PortRequest {
  id: string;
  tenantId: string;
  projectId: string | null;
  direction: PortDirection;
  phoneNumber: string;
  senderId: string | null;
  otherCarrier: string | null;
  otherAccountNumber: string | null;
  otherPin: string | null;
  serviceAddress: Record<string, unknown> | null;
  authorizedName: string;
  authorizedEmail: string | null;
  authorizedPhone: string | null;
  status: PortStatus;
  upstreamTicketId: string | null;
  focAt: string | null;
  rejectionReason: string | null;
  loaDocumentKey: string | null;
  billDocumentKey: string | null;
  notes: string | null;
  submittedAt: string | null;
  completedAt: string | null;
  canceledAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PortEvent {
  id: string;
  requestId: string;
  eventType: string;
  fromStatus: string | null;
  toStatus: string | null;
  actorId: string | null;
  actorKind: string | null;
  message: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
}

@Injectable()
export class NumberPortingService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- CRUD --------------------------------------------------------

  async list(tenantId: string, filter: { status?: PortStatus; direction?: PortDirection } = {}): Promise<PortRequest[]> {
    const params: unknown[] = [tenantId];
    const clauses: string[] = [`tenant_id = $1::uuid`];
    if (filter.status) {
      params.push(filter.status);
      clauses.push(`status = $${params.length}`);
    }
    if (filter.direction) {
      params.push(filter.direction);
      clauses.push(`direction = $${params.length}`);
    }
    const rows = await this.prisma.$queryRawUnsafe<RawRequest[]>(
      `SELECT * FROM number_port_requests WHERE ${clauses.join(' AND ')}
        ORDER BY created_at DESC LIMIT 500`,
      ...params,
    );
    return rows.map(toRequest);
  }

  async get(tenantId: string, id: string): Promise<PortRequest> {
    const rows = await this.prisma.$queryRawUnsafe<RawRequest[]>(
      `SELECT * FROM number_port_requests WHERE tenant_id = $1::uuid AND id = $2::uuid`,
      tenantId, id,
    );
    if (!rows.length) throw new NotFoundException(`port request ${id} not found`);
    return toRequest(rows[0]);
  }

  async create(tenantId: string, input: {
    direction: PortDirection;
    phoneNumber: string;
    projectId?: string;
    senderId?: string;
    otherCarrier?: string;
    otherAccountNumber?: string;
    otherPin?: string;
    serviceAddress?: Record<string, unknown>;
    authorizedName: string;
    authorizedEmail?: string;
    authorizedPhone?: string;
    notes?: string;
  }): Promise<PortRequest> {
    if (!/^\+[1-9]\d{6,14}$/.test(input.phoneNumber)) {
      throw new BadRequestException('phoneNumber must be E.164 format');
    }
    if (!input.authorizedName || input.authorizedName.length < 2) {
      throw new BadRequestException('authorizedName is required');
    }
    const id = crypto.randomUUID();
    try {
      await this.prisma.$executeRawUnsafe(
        `INSERT INTO number_port_requests
          (id, tenant_id, project_id, direction, phone_number, sender_id,
           other_carrier, other_account_number, other_pin, service_address,
           authorized_name, authorized_email, authorized_phone, notes)
         VALUES ($1::uuid,$2::uuid,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12,$13,$14)`,
        id, tenantId, input.projectId ?? null,
        input.direction, input.phoneNumber, input.senderId ?? null,
        input.otherCarrier ?? null, input.otherAccountNumber ?? null,
        input.otherPin ?? null,
        input.serviceAddress ? JSON.stringify(input.serviceAddress) : null,
        input.authorizedName,
        input.authorizedEmail ?? null, input.authorizedPhone ?? null,
        input.notes ?? null,
      );
    } catch (err: any) {
      if (/duplicate/i.test(String(err?.message))) {
        throw new ConflictException(
          `phoneNumber ${input.phoneNumber} already has an active port request`,
        );
      }
      throw err;
    }
    await this.writeEvent(id, 'STATUS_CHANGE', null, 'DRAFT', null, 'system', 'created');
    return this.get(tenantId, id);
  }

  async setDocuments(tenantId: string, id: string, docs: {
    loaDocumentKey?: string;
    billDocumentKey?: string;
  }): Promise<PortRequest> {
    await this.get(tenantId, id);
    await this.prisma.$executeRawUnsafe(
      `UPDATE number_port_requests
         SET loa_document_key = COALESCE($1, loa_document_key),
             bill_document_key = COALESCE($2, bill_document_key),
             updated_at = now()
       WHERE id = $3::uuid`,
      docs.loaDocumentKey ?? null, docs.billDocumentKey ?? null, id,
    );
    await this.writeEvent(id, 'DOCS_RECEIVED', null, null, null, 'system', 'documents attached');
    return this.get(tenantId, id);
  }

  // ---------- Transitions ------------------------------------------------

  async submit(tenantId: string, id: string, actorId?: string): Promise<PortRequest> {
    const req = await this.get(tenantId, id);
    this.assertTransition(req.status, 'SUBMITTED');
    if (req.direction === 'PORT_IN' && (!req.loaDocumentKey || !req.billDocumentKey)) {
      throw new BadRequestException(
        'PORT_IN requires both LOA and recent-bill documents before submission',
      );
    }
    await this.prisma.$executeRawUnsafe(
      `UPDATE number_port_requests
         SET status = 'SUBMITTED',
             submitted_at = COALESCE(submitted_at, now()),
             rejection_reason = NULL,
             updated_at = now()
       WHERE id = $1::uuid`,
      id,
    );
    await this.writeEvent(id, 'STATUS_CHANGE', req.status, 'SUBMITTED', actorId ?? null, 'tenant_member', 'submitted');
    return this.get(tenantId, id);
  }

  async setStatus(tenantId: string, id: string, to: PortStatus, opts: {
    actorId?: string;
    actorKind?: string;
    upstreamTicketId?: string;
    focAt?: string;
    rejectionReason?: string;
    message?: string;
  } = {}): Promise<PortRequest> {
    const req = await this.get(tenantId, id);
    this.assertTransition(req.status, to);
    if (to === 'REJECTED' && req.direction === 'PORT_OUT') {
      // FCC mandate: only legitimate reject for port-out is identity verification.
      // We don't enforce a strict reason set here, but we require *some* reason.
      if (!opts.rejectionReason || opts.rejectionReason.length < 5) {
        throw new BadRequestException(
          'PORT_OUT rejections require a documented rejectionReason (FCC mandate)',
        );
      }
    }
    const updates: string[] = [`status = '${to}'`, `updated_at = now()`];
    const params: unknown[] = [];
    if (opts.upstreamTicketId !== undefined) {
      params.push(opts.upstreamTicketId);
      updates.push(`upstream_ticket_id = $${params.length + 1}`);
    }
    if (opts.focAt !== undefined) {
      params.push(new Date(opts.focAt));
      updates.push(`foc_at = $${params.length + 1}`);
    }
    if (opts.rejectionReason !== undefined) {
      params.push(opts.rejectionReason);
      updates.push(`rejection_reason = $${params.length + 1}`);
    }
    if (to === 'COMPLETED') updates.push(`completed_at = now()`);
    if (to === 'CANCELED') updates.push(`canceled_at = now()`);
    await this.prisma.$executeRawUnsafe(
      `UPDATE number_port_requests SET ${updates.join(',')} WHERE id = $1::uuid`,
      id, ...params,
    );
    await this.writeEvent(
      id, 'STATUS_CHANGE', req.status, to,
      opts.actorId ?? null, opts.actorKind ?? 'system',
      opts.message ?? null, opts,
    );
    return this.get(tenantId, id);
  }

  async cancel(tenantId: string, id: string, actorId?: string, reason?: string): Promise<PortRequest> {
    return this.setStatus(tenantId, id, 'CANCELED', {
      actorId, actorKind: 'tenant_member',
      message: reason ?? 'canceled by tenant',
    });
  }

  async listEvents(tenantId: string, id: string): Promise<PortEvent[]> {
    await this.get(tenantId, id);
    const rows = await this.prisma.$queryRawUnsafe<RawEvent[]>(
      `SELECT * FROM number_port_events WHERE request_id = $1::uuid ORDER BY created_at ASC`,
      id,
    );
    return rows.map(toEvent);
  }

  // ---------- Helpers ----------------------------------------------------

  private assertTransition(from: PortStatus, to: PortStatus): void {
    const allowed = ALLOWED_TRANSITIONS[from] ?? [];
    if (!allowed.includes(to)) {
      throw new BadRequestException(`cannot transition ${from} → ${to}`);
    }
  }

  private async writeEvent(
    requestId: string,
    eventType: string,
    fromStatus: string | null,
    toStatus: string | null,
    actorId: string | null,
    actorKind: string,
    message: string | null,
    metadata: Record<string, unknown> = {},
  ): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO number_port_events
        (id, request_id, event_type, from_status, to_status,
         actor_id, actor_kind, message, metadata_json)
       VALUES (gen_random_uuid(), $1::uuid, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
      requestId, eventType, fromStatus, toStatus,
      actorId, actorKind, message, JSON.stringify(metadata),
    );
  }
}

// ---------- Row mappers --------------------------------------------------

interface RawRequest {
  id: string; tenant_id: string; project_id: string | null;
  direction: PortDirection; phone_number: string; sender_id: string | null;
  other_carrier: string | null; other_account_number: string | null;
  other_pin: string | null;
  service_address: Record<string, unknown> | null;
  authorized_name: string; authorized_email: string | null;
  authorized_phone: string | null;
  status: PortStatus; upstream_ticket_id: string | null;
  foc_at: Date | null; rejection_reason: string | null;
  loa_document_key: string | null; bill_document_key: string | null;
  notes: string | null;
  submitted_at: Date | null; completed_at: Date | null; canceled_at: Date | null;
  created_at: Date; updated_at: Date;
}
function toRequest(r: RawRequest): PortRequest {
  return {
    id: r.id, tenantId: r.tenant_id, projectId: r.project_id,
    direction: r.direction, phoneNumber: r.phone_number,
    senderId: r.sender_id,
    otherCarrier: r.other_carrier,
    otherAccountNumber: r.other_account_number,
    otherPin: r.other_pin,
    serviceAddress: r.service_address,
    authorizedName: r.authorized_name,
    authorizedEmail: r.authorized_email,
    authorizedPhone: r.authorized_phone,
    status: r.status,
    upstreamTicketId: r.upstream_ticket_id,
    focAt: r.foc_at?.toISOString() ?? null,
    rejectionReason: r.rejection_reason,
    loaDocumentKey: r.loa_document_key,
    billDocumentKey: r.bill_document_key,
    notes: r.notes,
    submittedAt: r.submitted_at?.toISOString() ?? null,
    completedAt: r.completed_at?.toISOString() ?? null,
    canceledAt: r.canceled_at?.toISOString() ?? null,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}

interface RawEvent {
  id: string; request_id: string; event_type: string;
  from_status: string | null; to_status: string | null;
  actor_id: string | null; actor_kind: string | null;
  message: string | null; metadata_json: Record<string, unknown>;
  created_at: Date;
}
function toEvent(r: RawEvent): PortEvent {
  return {
    id: r.id, requestId: r.request_id, eventType: r.event_type,
    fromStatus: r.from_status, toStatus: r.to_status,
    actorId: r.actor_id, actorKind: r.actor_kind,
    message: r.message,
    metadata: r.metadata_json ?? {},
    createdAt: r.created_at.toISOString(),
  };
}
