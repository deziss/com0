// Per-contact consent timeline.
//
// Every consent state change appends a hash-chained row. The current
// Contact flags + the chain together answer the regulator's two
// questions:
//
//   1. "Right now, can you contact this person on this channel?"
//   2. "Prove they gave consent (or withdrew it) at every step."
//
// Hot-path callers (preference center, STOP-reply handler, DSR
// service, operator dashboard) call `record()` on every flip. The
// Contact row's flag is updated in the same transaction.

import { BadRequestException, Injectable } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type ConsentChannel = 'EMAIL' | 'SMS' | 'WHATSAPP' | 'PUSH' | 'VOICE';
export type ConsentSource =
  | 'CHECKBOX'
  | 'DOUBLE_OPT_IN'
  | 'PREFERENCE'
  | 'OPERATOR'
  | 'SUPPRESSION'
  | 'DSR'
  | 'IMPORT';

export interface ConsentEvent {
  id: string;
  contactId: string;
  channel: ConsentChannel;
  granted: boolean;
  source: ConsentSource;
  evidence: Record<string, unknown> | null;
  correlatedWith: string | null;
  occurredAt: string;
  rowHash: string;
}

interface RecordInput {
  tenantId: string;
  projectId: string;
  contactId: string;
  channel: ConsentChannel;
  granted: boolean;
  source: ConsentSource;
  evidence?: Record<string, unknown>;
  correlatedWith?: string;
}

@Injectable()
export class ConsentTimelineService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Append (called from every consent-touching surface) -------

  async record(input: RecordInput): Promise<ConsentEvent> {
    if (!input.contactId || !input.channel) {
      throw new BadRequestException('contactId + channel required');
    }
    // Pull the latest hash for this contact so the chain stays in
    // order. We use a transaction-scoped advisory lock keyed by the
    // contact id so two concurrent record() calls can't fork the
    // chain.
    const lockKey = hashLockKey(input.contactId);
    const id = crypto.randomUUID();
    const occurredAt = new Date();

    return await this.prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock($1)`, lockKey);

      type PrevRow = { row_hash: string };
      const prevRows = await tx.$queryRawUnsafe<PrevRow[]>(
        `SELECT row_hash FROM consent_events
         WHERE contact_id = $1::uuid
         ORDER BY occurred_at DESC LIMIT 1`,
        input.contactId,
      );
      const prevHash = prevRows[0]?.row_hash ?? null;

      const rowHash = computeRowHash({
        id,
        tenantId: input.tenantId,
        contactId: input.contactId,
        channel: input.channel,
        granted: input.granted,
        source: input.source,
        evidence: input.evidence ?? null,
        correlatedWith: input.correlatedWith ?? null,
        occurredAt,
        prevHash,
      });

      await tx.$executeRawUnsafe(
        `INSERT INTO consent_events
          (id, tenant_id, project_id, contact_id, channel, granted, source,
           evidence_json, correlated_with, occurred_at, prev_hash, row_hash)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7,
                 $8::jsonb, $9, $10, $11, $12)`,
        id,
        input.tenantId,
        input.projectId,
        input.contactId,
        input.channel,
        input.granted,
        input.source,
        JSON.stringify(input.evidence ?? null),
        input.correlatedWith ?? null,
        occurredAt,
        prevHash,
        rowHash,
      );

      // Mirror to the Contact row's flags so downstream consumers
      // (dispatcher, suppression check) read a single hot field.
      const fieldName = consentFieldFor(input.channel);
      await tx.$executeRawUnsafe(
        `UPDATE contacts SET "${fieldName}" = $1, "updatedAt" = now() WHERE id = $2::uuid`,
        input.granted,
        input.contactId,
      );

      return {
        id,
        contactId: input.contactId,
        channel: input.channel,
        granted: input.granted,
        source: input.source,
        evidence: input.evidence ?? null,
        correlatedWith: input.correlatedWith ?? null,
        occurredAt: occurredAt.toISOString(),
        rowHash,
      };
    });
  }

  // ---------- Reads ------------------------------------------------------

  async forContact(
    tenantId: string,
    contactId: string,
    opts: { channel?: ConsentChannel; limit?: number } = {},
  ): Promise<ConsentEvent[]> {
    type Row = RawEvent;
    const limit = Math.min(Math.max(opts.limit ?? 200, 1), 1000);
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id, contact_id, channel, granted, source, evidence_json,
              correlated_with, occurred_at, row_hash
       FROM consent_events
       WHERE tenant_id = $1::uuid AND contact_id = $2::uuid
         ${opts.channel ? `AND channel = $4` : ''}
       ORDER BY occurred_at DESC
       LIMIT $3`,
      tenantId,
      contactId,
      limit,
      ...(opts.channel ? [opts.channel] : []),
    );
    return rows.map(toEvent);
  }

  // Latest verdict per channel — useful for the contact-detail tile
  // that says "Email: opted-in via PREFERENCE, 2026-04-12".
  async currentForContact(
    tenantId: string,
    contactId: string,
  ): Promise<Record<ConsentChannel, ConsentEvent | null>> {
    type Row = RawEvent;
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT DISTINCT ON (channel)
              id, contact_id, channel, granted, source, evidence_json,
              correlated_with, occurred_at, row_hash
       FROM consent_events
       WHERE tenant_id = $1::uuid AND contact_id = $2::uuid
       ORDER BY channel, occurred_at DESC`,
      tenantId,
      contactId,
    );
    const out: Record<ConsentChannel, ConsentEvent | null> = {
      EMAIL: null,
      SMS: null,
      WHATSAPP: null,
      PUSH: null,
      VOICE: null,
    };
    for (const r of rows) {
      out[r.channel] = toEvent(r);
    }
    return out;
  }

  // Verify the chain for one contact. The auditor's "prove this
  // record wasn't tampered" answer.
  async verifyChain(
    tenantId: string,
    contactId: string,
  ): Promise<{ ok: boolean; rowsChecked: number; firstBreakRowId: string | null }> {
    type Row = {
      id: string;
      tenant_id: string;
      contact_id: string;
      channel: ConsentChannel;
      granted: boolean;
      source: ConsentSource;
      evidence_json: Record<string, unknown> | null;
      correlated_with: string | null;
      occurred_at: Date;
      prev_hash: string | null;
      row_hash: string;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id, tenant_id, contact_id, channel, granted, source, evidence_json,
              correlated_with, occurred_at, prev_hash, row_hash
       FROM consent_events
       WHERE tenant_id = $1::uuid AND contact_id = $2::uuid
       ORDER BY occurred_at ASC`,
      tenantId,
      contactId,
    );
    let prev: string | null = null;
    let rowsChecked = 0;
    for (const r of rows) {
      rowsChecked++;
      if (r.prev_hash !== prev) {
        return { ok: false, rowsChecked, firstBreakRowId: r.id };
      }
      const expected = computeRowHash({
        id: r.id,
        tenantId: r.tenant_id,
        contactId: r.contact_id,
        channel: r.channel,
        granted: r.granted,
        source: r.source,
        evidence: r.evidence_json,
        correlatedWith: r.correlated_with,
        occurredAt: r.occurred_at,
        prevHash: r.prev_hash,
      });
      if (expected !== r.row_hash) {
        return { ok: false, rowsChecked, firstBreakRowId: r.id };
      }
      prev = r.row_hash;
    }
    return { ok: true, rowsChecked, firstBreakRowId: null };
  }
}

// ---------- Helpers --------------------------------------------------------

interface ChainMaterial {
  id: string;
  tenantId: string;
  contactId: string;
  channel: ConsentChannel;
  granted: boolean;
  source: ConsentSource;
  evidence: Record<string, unknown> | null;
  correlatedWith: string | null;
  occurredAt: Date;
  prevHash: string | null;
}

function computeRowHash(m: ChainMaterial): string {
  const canonical = JSON.stringify({
    id: m.id,
    tenantId: m.tenantId,
    contactId: m.contactId,
    channel: m.channel,
    granted: m.granted,
    source: m.source,
    evidence: m.evidence ?? null,
    correlatedWith: m.correlatedWith ?? null,
    occurredAt: m.occurredAt.toISOString(),
    prevHash: m.prevHash,
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

function consentFieldFor(channel: ConsentChannel): string {
  return (
    {
      EMAIL: 'consentEmail',
      SMS: 'consentSms',
      WHATSAPP: 'consentWhatsapp',
      PUSH: 'consentPush',
      VOICE: 'consentVoice',
    } as const
  )[channel];
}

// Postgres advisory locks take a bigint; we hash the contact id into a
// stable 64-bit number. Collisions are fine — the worst case is two
// chains for *different* contacts sharing a lock and serializing.
function hashLockKey(contactId: string): bigint {
  const h = crypto.createHash('sha256').update(contactId).digest();
  // Read the first 8 bytes as a signed 64-bit integer.
  return h.readBigInt64BE(0);
}

interface RawEvent {
  id: string;
  contact_id: string;
  channel: ConsentChannel;
  granted: boolean;
  source: ConsentSource;
  evidence_json: Record<string, unknown> | null;
  correlated_with: string | null;
  occurred_at: Date;
  row_hash: string;
}

function toEvent(r: RawEvent): ConsentEvent {
  return {
    id: r.id,
    contactId: r.contact_id,
    channel: r.channel,
    granted: r.granted,
    source: r.source,
    evidence: r.evidence_json,
    correlatedWith: r.correlated_with,
    occurredAt: r.occurred_at.toISOString(),
    rowHash: r.row_hash,
  };
}
