// Audit log diff viewer.
//
// The audit chain captures `metadataJson.before` / `metadataJson.after`
// snapshots for `*.update` events on common resources (template /
// agent / webhook / sender / routing rule). This service renders the
// "what changed?" view operators want when chasing a regression:
//
//   • get(resourceId)          — chronological list of events with a
//                                computed diff per event (inline +
//                                JSON-pointer paths for deep keys).
//
//   • compare(eventA, eventB)  — diff between two arbitrary points in
//                                the same resource's history. Useful
//                                for "the template was right last
//                                Monday — what's changed since?".
//
// We deliberately compute diffs on read instead of storing them — the
// underlying `before` / `after` blobs already capture full state, and
// recomputing is cheap. Avoids a schema change every time we want to
// surface a new diff format.

import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';

export interface DiffEntry {
  // JSON-pointer style path: ["body", "subject"] / ["webhook","topics","2"].
  path: string[];
  kind: 'ADDED' | 'REMOVED' | 'CHANGED';
  before: unknown;
  after: unknown;
}

export interface ResourceChangeEvent {
  eventId: string;
  action: string;
  actorId: string | null;
  actorKind: string;
  occurredAt: string;
  rowHash: string;
  // The diff between this event's before/after — empty array when the
  // event didn't carry both snapshots (creates / deletes).
  diff: DiffEntry[];
  // Raw before/after for the dashboard's "raw view" tab.
  before: unknown;
  after: unknown;
}

@Injectable()
export class AuditDiffService {
  constructor(private readonly prisma: PrismaService) {}

  // Chronological diff history for a single resource. The dashboard
  // renders this as a vertical "git log" of changes.
  async historyFor(input: {
    tenantId: string;
    resourceType: string;
    resourceId: string;
    limit?: number;
  }): Promise<ResourceChangeEvent[]> {
    type Row = AuditRow;
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id, "actorId", "actorKind", action, "metadataJson",
              "rowHash", "createdAt"
       FROM audit_events
       WHERE "tenantId" = $1::uuid
         AND "resourceType" = $2
         AND "resourceId" = $3::uuid
       ORDER BY "createdAt" DESC
       LIMIT $4`,
      input.tenantId,
      input.resourceType,
      input.resourceId,
      Math.min(Math.max(input.limit ?? 50, 1), 500),
    );

    return rows.map((r) => {
      const meta = (r.metadataJson ?? {}) as Record<string, unknown>;
      const before = meta.before;
      const after = meta.after;
      const diff = before !== undefined && after !== undefined ? buildDiff(before, after) : [];
      return {
        eventId: r.id,
        action: r.action,
        actorId: r.actorId,
        actorKind: r.actorKind,
        occurredAt: r.createdAt.toISOString(),
        rowHash: r.rowHash,
        diff,
        before: before ?? null,
        after: after ?? null,
      };
    });
  }

  // Diff between two arbitrary events. Both must reference the same
  // resource — refuse cross-resource compares to avoid the obvious
  // foot-gun.
  async compare(input: {
    tenantId: string;
    eventAId: string;
    eventBId: string;
  }): Promise<{
    eventA: { id: string; occurredAt: string; snapshot: unknown };
    eventB: { id: string; occurredAt: string; snapshot: unknown };
    diff: DiffEntry[];
  }> {
    type Row = AuditRow & { resourceType: string; resourceId: string | null };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id, "actorId", "actorKind", action, "metadataJson", "rowHash",
              "createdAt", "resourceType", "resourceId"
       FROM audit_events
       WHERE "tenantId" = $1::uuid AND id = ANY($2::uuid[])
       ORDER BY "createdAt" ASC`,
      input.tenantId,
      [input.eventAId, input.eventBId],
    );
    if (rows.length !== 2) {
      throw new NotFoundException('one or both audit events not found');
    }
    if (rows[0].resourceId !== rows[1].resourceId || rows[0].resourceType !== rows[1].resourceType) {
      throw new ForbiddenException('events must reference the same resource');
    }
    const snapA = pickSnapshot(rows[0].metadataJson);
    const snapB = pickSnapshot(rows[1].metadataJson);
    return {
      eventA: { id: rows[0].id, occurredAt: rows[0].createdAt.toISOString(), snapshot: snapA },
      eventB: { id: rows[1].id, occurredAt: rows[1].createdAt.toISOString(), snapshot: snapB },
      diff: buildDiff(snapA, snapB),
    };
  }

  // For the dashboard's "show me the latest snapshot" tab — falls back
  // to the most recent event with an `after` blob when the resource
  // has no current row.
  async latestSnapshot(input: {
    tenantId: string;
    resourceType: string;
    resourceId: string;
  }): Promise<{ snapshot: unknown; eventId: string | null; occurredAt: string | null }> {
    type Row = { id: string; metadataJson: unknown; createdAt: Date };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id, "metadataJson", "createdAt"
       FROM audit_events
       WHERE "tenantId" = $1::uuid
         AND "resourceType" = $2
         AND "resourceId" = $3::uuid
       ORDER BY "createdAt" DESC LIMIT 1`,
      input.tenantId,
      input.resourceType,
      input.resourceId,
    );
    if (!rows[0]) {
      return { snapshot: null, eventId: null, occurredAt: null };
    }
    return {
      snapshot: pickSnapshot(rows[0].metadataJson),
      eventId: rows[0].id,
      occurredAt: rows[0].createdAt.toISOString(),
    };
  }
}

// ---------- Diff helpers ---------------------------------------------------

function pickSnapshot(metadata: unknown): unknown {
  const m = (metadata ?? {}) as Record<string, unknown>;
  if (m.after !== undefined) return m.after;
  if (m.before !== undefined) return m.before;
  return m;
}

// Recursive diff. Depth-bounded because a malicious before/after blob
// could in theory be deeply nested; 16 covers every realistic
// resource shape we audit.
const MAX_DEPTH = 16;

export function buildDiff(before: unknown, after: unknown, path: string[] = [], depth = 0): DiffEntry[] {
  if (depth > MAX_DEPTH) return [];
  if (deepEqual(before, after)) return [];

  const beforeIsObject = isPlainObject(before);
  const afterIsObject = isPlainObject(after);

  if (beforeIsObject && afterIsObject) {
    const out: DiffEntry[] = [];
    const keys = new Set<string>([
      ...Object.keys(before as Record<string, unknown>),
      ...Object.keys(after as Record<string, unknown>),
    ]);
    for (const key of keys) {
      const b = (before as Record<string, unknown>)[key];
      const a = (after as Record<string, unknown>)[key];
      out.push(...buildDiff(b, a, [...path, key], depth + 1));
    }
    return out;
  }

  if (Array.isArray(before) && Array.isArray(after)) {
    const out: DiffEntry[] = [];
    const max = Math.max(before.length, after.length);
    for (let i = 0; i < max; i++) {
      out.push(...buildDiff(before[i], after[i], [...path, String(i)], depth + 1));
    }
    return out;
  }

  if (before === undefined) return [{ path, kind: 'ADDED', before: undefined, after }];
  if (after === undefined) return [{ path, kind: 'REMOVED', before, after: undefined }];
  return [{ path, kind: 'CHANGED', before, after }];
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  if (typeof a !== typeof b) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const ao = a as Record<string, unknown>;
    const bo = b as Record<string, unknown>;
    const ak = Object.keys(ao);
    const bk = Object.keys(bo);
    if (ak.length !== bk.length) return false;
    for (const k of ak) {
      if (!deepEqual(ao[k], bo[k])) return false;
    }
    return true;
  }
  return false;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// ---------- Mapping --------------------------------------------------------

interface AuditRow {
  id: string;
  actorId: string | null;
  actorKind: string;
  action: string;
  metadataJson: Record<string, unknown> | null;
  rowHash: string;
  createdAt: Date;
}
