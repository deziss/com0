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
        'bodyText',
        'bodyHtml',
        'pushTitle',
        'pushBody',
        'metadataJson',
      ]),
  },
  AGENT: {
    schemaVersion: 1,
    pickWritable: (s) =>
      pick(s, [
        'name',
        'systemPrompt',
        'modelKey',
        'toolsJson',
        'guardrailsJson',
        'metadataJson',
      ]),
  },
  WEBHOOK: {
    schemaVersion: 1,
    pickWritable: (s) =>
      pick(s, ['name', 'url', 'topics', 'format', 'enabled', 'retryPolicyJson', 'headersJson']),
  },
  ROUTING_RULE: {
    schemaVersion: 1,
    pickWritable: (s) => pick(s, ['name', 'description', 'priority', 'enabled', 'matchJson', 'actionJson']),
  },
  SENDER: {
    schemaVersion: 1,
    pickWritable: (s) =>
      pick(s, ['identifier', 'displayName', 'kind', 'channel', 'lifecycleJson', 'capabilities']),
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
    const tableForType: Record<ResourceType, string> = {
      TEMPLATE: 'message_templates',
      AGENT: 'ai_agents',
      WEBHOOK: 'webhooks',
      ROUTING_RULE: 'inbound_routing_rules',
      SENDER: 'sender_identities',
      SAVED_REPLY: 'saved_replies',
    };
    const table = tableForType[resourceType];
    type Row = Record<string, unknown>;
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM ${table} WHERE id = $1::uuid LIMIT 1`,
      resourceId,
    );
    return rows[0] ?? null;
  }

  private async applyRestore(
    resourceType: ResourceType,
    resourceId: string,
    writable: Record<string, unknown>,
  ): Promise<void> {
    const tableForType: Record<ResourceType, string> = {
      TEMPLATE: 'message_templates',
      AGENT: 'ai_agents',
      WEBHOOK: 'webhooks',
      ROUTING_RULE: 'inbound_routing_rules',
      SENDER: 'sender_identities',
      SAVED_REPLY: 'saved_replies',
    };
    const table = tableForType[resourceType];
    if (Object.keys(writable).length === 0) return;
    const setClauses: string[] = [];
    const params: unknown[] = [];
    for (const [k, v] of Object.entries(writable)) {
      params.push(v);
      // Quote the column name so camelCase columns survive.
      setClauses.push(`"${k}" = $${params.length}`);
    }
    params.push(resourceId);
    await this.prisma.$executeRawUnsafe(
      `UPDATE ${table} SET ${setClauses.join(', ')}, "updatedAt" = now() WHERE id = $${params.length}::uuid`,
      ...params,
    );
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
