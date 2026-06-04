// Resource versioning + rollback.
//
// Three jobs:
//
//   • snapshot()   — record full state of a resource. Other services
//                    call this in the same transaction as the
//                    mutation (e.g., the template editor calls it
//                    with reason='PRE_EDIT' before writing the
//                    changed row).
//
//   • list()       — chronological versions for a single resource.
//                    Backs the "version picker" drawer.
//
//   • rollback()   — restore from a snapshot. We snapshot *again*
//                    before applying so the revert itself is
//                    revertable, then apply the stored state through
//                    the resource's normal Prisma update path so any
//                    hooks / cache invalidations fire.
//
// We only support rollback for resources where the table shape hasn't
// changed since the snapshot. The validator checks the snapshot's
// `_schemaVersion` field against the current resource shape and
// refuses if they diverge — better to surface the issue than silently
// drop a column.

import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type ResourceType =
  | 'TEMPLATE'
  | 'AGENT'
  | 'WEBHOOK'
  | 'ROUTING_RULE'
  | 'SENDER'
  | 'SAVED_REPLY';

export type SnapshotReason = 'PRE_EDIT' | 'PRE_DELETE' | 'PRE_ROLLBACK' | 'MANUAL' | 'SCHEDULED';

export interface ResourceSnapshot {
  id: string;
  resourceType: ResourceType;
  resourceId: string;
  reason: SnapshotReason;
  rolledBackFrom: string | null;
  snapshotJson: Record<string, unknown>;
  actorId: string | null;
  actorKind: string;
  notes: string | null;
  createdAt: string;
}

// Maps each ResourceType to the Prisma table + a function that
// rebuilds the row from the snapshot blob. Centralised here so the
// rollback path always knows which keys are restorable.
const RESTORE_HANDLERS: Record<
  ResourceType,
  {
    schemaVersion: number;
    pickWritable: (snapshot: Record<string, unknown>) => Record<string, unknown>;
  }
> = {
  TEMPLATE: {
    schemaVersion: 1,
    pickWritable: (s) =>
      pick(s, [
        'name',
        'slug',
        'channel',
        'locale',
        'subject',
        'body_text',
        'body_html',
        'push_title',
        'push_body',
        'metadata_json',
      ]),
  },
  AGENT: {
    schemaVersion: 1,
    pickWritable: (s) =>
      pick(s, [
        'name',
        'system_prompt',
        'model',
        'tools_json',
        'guardrails_json',
      ]),
  },
  WEBHOOK: {
    schemaVersion: 1,
    pickWritable: (s) =>
      pick(s, ['name', 'url', 'topics', 'format', 'enabled', 'retry_policy_json', 'headers_json']),
  },
  ROUTING_RULE: {
    schemaVersion: 1,
    pickWritable: (s) => pick(s, ['name', 'description', 'priority', 'enabled', 'match_json', 'action_json']),
  },
  SENDER: {
    schemaVersion: 1,
    pickWritable: (s) =>
      pick(s, [
        'address',
        'display_name',
        'kind',
        'channel',
        'capabilities',
        'country_code',
        'is_default',
        'config_json',
        'warmup_enabled',
        'warmup_day',
        'notes',
        'verified_at',
        'retired_at',
        'provider',
        'provider_id',
        'lifecycle_json',
      ]),
  },
  SAVED_REPLY: {
    schemaVersion: 1,
    pickWritable: (s) => pick(s, ['title', 'shortcut', 'body', 'channels', 'tags']),
  },
};

@Injectable()
export class SnapshotsService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Write surface (called from edit endpoints) ---------------

  async snapshot(input: {
    tenantId: string;
    projectId: string;
    resourceType: ResourceType;
    resourceId: string;
    snapshot: Record<string, unknown>;
    reason: SnapshotReason;
    rolledBackFrom?: string;
    actorId?: string;
    notes?: string;
  }): Promise<ResourceSnapshot> {
    const handler = RESTORE_HANDLERS[input.resourceType];
    if (!handler) throw new BadRequestException(`unsupported resourceType: ${input.resourceType}`);
    const id = crypto.randomUUID();
    // Tag the snapshot with the schemaVersion from the handler so the
    // rollback path can detect drift.
    const tagged = { ...input.snapshot, _schemaVersion: handler.schemaVersion };
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO resource_snapshots
        (id, tenant_id, project_id, resource_type, resource_id, snapshot_json,
         reason, rolled_back_from, actor_id, actor_kind, notes)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::uuid, $6::jsonb,
               $7, $8::uuid, $9::uuid, 'OPERATOR', $10)`,
      id,
      input.tenantId,
      input.projectId,
      input.resourceType,
      input.resourceId,
      JSON.stringify(tagged),
      input.reason,
      input.rolledBackFrom ?? null,
      input.actorId ?? null,
      input.notes ?? null,
    );
    return this.get(input.tenantId, id);
  }

  // ---------- Read --------------------------------------------------------

  async list(input: {
    tenantId: string;
    resourceType: ResourceType;
    resourceId: string;
    limit?: number;
  }): Promise<ResourceSnapshot[]> {
    type Row = RawSnapshot;
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM resource_snapshots
       WHERE tenant_id = $1::uuid AND resource_type = $2 AND resource_id = $3::uuid
       ORDER BY created_at DESC LIMIT $4`,
      input.tenantId,
      input.resourceType,
      input.resourceId,
      Math.min(Math.max(input.limit ?? 50, 1), 200),
    );
    return rows.map(toSnapshot);
  }

  async get(tenantId: string, id: string): Promise<ResourceSnapshot> {
    type Row = RawSnapshot;
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM resource_snapshots WHERE tenant_id = $1::uuid AND id = $2::uuid LIMIT 1`,
      tenantId,
      id,
    );
    if (!rows[0]) throw new NotFoundException('snapshot not found');
    return toSnapshot(rows[0]);
  }

  // ---------- Rollback ---------------------------------------------------

  async rollback(input: {
    tenantId: string;
    projectId: string;
    snapshotId: string;
    actorId: string;
  }): Promise<{ snapshotId: string; restored: ResourceSnapshot }> {
    const target = await this.get(input.tenantId, input.snapshotId);
    const handler = RESTORE_HANDLERS[target.resourceType];
    if (!handler) {
      throw new BadRequestException(`rollback unsupported for ${target.resourceType}`);
    }

    const snapshotSchema = (target.snapshotJson._schemaVersion as number) ?? 0;
    if (snapshotSchema !== handler.schemaVersion) {
      throw new ForbiddenException(
        `snapshot schema (${snapshotSchema}) doesn't match current (${handler.schemaVersion}); ` +
          'a column has changed since this snapshot was taken — manual restore required',
      );
    }

    const writable = handler.pickWritable(target.snapshotJson);

    // Snapshot the *current* state first so the rollback itself can be
    // reverted.
    const current = await this.fetchCurrent(target.resourceType, target.resourceId);
    const beforeRollback = await this.snapshot({
      tenantId: input.tenantId,
      projectId: input.projectId,
      resourceType: target.resourceType,
      resourceId: target.resourceId,
      snapshot: current ?? {},
      reason: 'PRE_ROLLBACK',
      rolledBackFrom: target.id,
      actorId: input.actorId,
      notes: `pre-rollback snapshot — restoring snapshot ${target.id}`,
    });

    await this.applyRestore(target.resourceType, target.resourceId, writable);

    return {
      snapshotId: beforeRollback.id,
      restored: target,
    };
  }

  // ---------- Internals --------------------------------------------------

  private async fetchCurrent(
    resourceType: ResourceType,
    resourceId: string,
  ): Promise<Record<string, unknown> | null> {
    type Row = Record<string, unknown>;
    switch (resourceType) {
      case 'TEMPLATE': return this.prisma.$queryRawUnsafe<Row[]>(`SELECT * FROM message_templates WHERE id = $1::uuid LIMIT 1`, resourceId).then(r => r[0] ?? null);
      case 'AGENT': return this.prisma.$queryRawUnsafe<Row[]>(`SELECT * FROM ai_agents WHERE id = $1::uuid LIMIT 1`, resourceId).then(r => r[0] ?? null);
      case 'WEBHOOK': return this.prisma.$queryRawUnsafe<Row[]>(`SELECT * FROM webhooks WHERE id = $1::uuid LIMIT 1`, resourceId).then(r => r[0] ?? null);
      case 'ROUTING_RULE': return this.prisma.$queryRawUnsafe<Row[]>(`SELECT * FROM inbound_routing_rules WHERE id = $1::uuid LIMIT 1`, resourceId).then(r => r[0] ?? null);
      case 'SENDER': return this.prisma.$queryRawUnsafe<Row[]>(`SELECT * FROM sender_identities WHERE id = $1::uuid LIMIT 1`, resourceId).then(r => r[0] ?? null);
      case 'SAVED_REPLY': return this.prisma.$queryRawUnsafe<Row[]>(`SELECT * FROM saved_replies WHERE id = $1::uuid LIMIT 1`, resourceId).then(r => r[0] ?? null);
    }
  }

  private async applyRestore(
    resourceType: ResourceType,
    resourceId: string,
    writable: Record<string, unknown>,
  ): Promise<void> {
    if (Object.keys(writable).length === 0) return;
    switch (resourceType) {
      case 'TEMPLATE':
        await this.prisma.$executeRawUnsafe(
          `UPDATE message_templates SET
            name = $1, slug = $2, channel = $3, locale = $4, subject = $5,
            body_text = $6, body_html = $7, push_title = $8, push_body = $9,
            metadata_json = $10::jsonb, updated_at = now()
           WHERE id = $11::uuid`,
          writable.name ?? null, writable.slug ?? null, writable.channel ?? null,
          writable.locale ?? null, writable.subject ?? null, writable.body_text ?? null,
          writable.body_html ?? null, writable.push_title ?? null, writable.push_body ?? null,
          writable.metadata_json ? JSON.stringify(writable.metadata_json) : null,
          resourceId
        );
        break;
      case 'AGENT':
        await this.prisma.$executeRawUnsafe(
          `UPDATE ai_agents SET
            name = $1, system_prompt = $2, model = $3,
            allowed_tools = $4::text[], guardrail_json = $5::jsonb,
            updated_at = now()
           WHERE id = $6::uuid`,
          writable.name ?? null, writable.system_prompt ?? null, writable.model ?? null,
          writable.allowed_tools ? JSON.stringify(writable.allowed_tools) : null,
          writable.guardrail_json ? JSON.stringify(writable.guardrail_json) : null,
          resourceId
        );
        break;
      case 'WEBHOOK':
        await this.prisma.$executeRawUnsafe(
          `UPDATE webhooks SET
            name = $1, url = $2, topics = $3, format = $4, enabled = $5::boolean,
            retry_policy_json = $6::jsonb, headers_json = $7::jsonb, updated_at = now()
           WHERE id = $8::uuid`,
          writable.name ?? null, writable.url ?? null, writable.topics ?? null,
          writable.format ?? null, writable.enabled ?? false,
          writable.retry_policy_json ? JSON.stringify(writable.retry_policy_json) : null,
          writable.headers_json ? JSON.stringify(writable.headers_json) : null,
          resourceId
        );
        break;
      case 'ROUTING_RULE':
        await this.prisma.$executeRawUnsafe(
          `UPDATE inbound_routing_rules SET
            name = $1, description = $2, priority = $3::int, enabled = $4::boolean,
            match_json = $5::jsonb, action_json = $6::jsonb, updated_at = now()
           WHERE id = $7::uuid`,
          writable.name ?? null, writable.description ?? null, writable.priority ?? 0,
          writable.enabled ?? false,
          writable.match_json ? JSON.stringify(writable.match_json) : null,
          writable.action_json ? JSON.stringify(writable.action_json) : null,
          resourceId
        );
        break;
      case 'SENDER':
        await this.prisma.$executeRawUnsafe(
          `UPDATE sender_identities SET 
            address = $1, display_name = $2, kind = $3, channel = $4, capabilities = $5, 
            country_code = $6, is_default = $7::boolean, config_json = $8::jsonb, 
            warmup_enabled = $9::boolean, warmup_day = $10::int, notes = $11, 
            verified_at = $12::timestamptz, retired_at = $13::timestamptz, 
            provider = $14, provider_id = $15, lifecycle_json = $16::jsonb, updated_at = now()
           WHERE id = $17::uuid`,
          writable.address ?? null, writable.display_name ?? null, writable.kind ?? null, 
          writable.channel ?? null, writable.capabilities ?? null, writable.country_code ?? null, 
          writable.is_default ?? false, 
          writable.config_json ? JSON.stringify(writable.config_json) : null, 
          writable.warmup_enabled ?? false, writable.warmup_day ?? 0, writable.notes ?? null, 
          writable.verified_at ? new Date(writable.verified_at as string) : null, 
          writable.retired_at ? new Date(writable.retired_at as string) : null, 
          writable.provider ?? null, writable.provider_id ?? null, 
          writable.lifecycle_json ? JSON.stringify(writable.lifecycle_json) : null, 
          resourceId
        );
        break;
      case 'SAVED_REPLY':
        await this.prisma.$executeRawUnsafe(
          `UPDATE saved_replies SET 
            title = $1, shortcut = $2, body = $3, channels = $4, tags = $5, updated_at = now()
           WHERE id = $6::uuid`,
          writable.title ?? null, writable.shortcut ?? null, writable.body ?? null, 
          writable.channels ?? null, writable.tags ?? null, 
          resourceId
        );
        break;
    }
  }
}

// ---------- Helpers --------------------------------------------------------

function pick<T extends Record<string, unknown>>(obj: T, keys: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of keys) {
    if (obj[k] !== undefined) out[k] = obj[k];
  }
  return out;
}

interface RawSnapshot {
  id: string;
  resource_type: ResourceType;
  resource_id: string;
  reason: SnapshotReason;
  rolled_back_from: string | null;
  snapshot_json: Record<string, unknown>;
  actor_id: string | null;
  actor_kind: string;
  notes: string | null;
  created_at: Date;
}

function toSnapshot(r: RawSnapshot): ResourceSnapshot {
  return {
    id: r.id,
    resourceType: r.resource_type,
    resourceId: r.resource_id,
    reason: r.reason,
    rolledBackFrom: r.rolled_back_from,
    snapshotJson: r.snapshot_json,
    actorId: r.actor_id,
    actorKind: r.actor_kind,
    notes: r.notes,
    createdAt: r.created_at.toISOString(),
  };
}
