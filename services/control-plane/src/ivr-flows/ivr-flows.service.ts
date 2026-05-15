// IVR flow engine — state-machine definitions for voice calls.
//
// What this service owns: the *definition* side (flows, versions, number
// bindings) and a thin walk() helper that advances a session by one step.
// The actual call-leg media (TTS playback, DTMF gather, transfer) is the
// voice dispatcher's job; it calls walk() over RPC after each user input
// and the response tells it which provider verb to execute next.
//
// Versioning rule we enforce here: once a flow version is PUBLISHED it is
// immutable. The only way to "change" it is to author a new DRAFT version
// and publish that. Existing in-flight calls keep running on the version
// they started on (`ivr_sessions.flow_version_id` is captured at start).
// This keeps mid-call edits from corrupting active sessions and makes
// every call auditable to a specific version.

import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type VersionStatus = 'DRAFT' | 'PUBLISHED' | 'ARCHIVED';
export type SessionStatus = 'ACTIVE' | 'COMPLETED' | 'FAILED' | 'TRANSFERRED' | 'HANGUP';

export interface IvrFlow {
  id: string;
  tenantId: string;
  projectId: string;
  name: string;
  description: string | null;
  publishedVersionId: string | null;
  isDefault: boolean;
  tags: string[];
  createdAt: string;
  updatedAt: string;
}

export interface IvrFlowVersion {
  id: string;
  flowId: string;
  version: number;
  status: VersionStatus;
  definition: Record<string, unknown>;
  testCases: unknown[];
  notes: string | null;
  createdAt: string;
  publishedAt: string | null;
}

export interface IvrSession {
  id: string;
  flowId: string;
  flowVersionId: string;
  callId: string;
  fromNumber: string | null;
  toNumber: string | null;
  status: SessionStatus;
  currentNode: string | null;
  variables: Record<string, unknown>;
  steps: unknown[];
  startedAt: string;
  lastStepAt: string;
  completedAt: string | null;
}

@Injectable()
export class IvrFlowsService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Flow CRUD ---------------------------------------------------

  async listFlows(tenantId: string, projectId: string): Promise<IvrFlow[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawFlow[]>(
      `SELECT * FROM ivr_flows
        WHERE tenant_id = $1::uuid AND project_id = $2::uuid
        ORDER BY name ASC`,
      tenantId, projectId,
    );
    return rows.map(toFlow);
  }

  async getFlow(tenantId: string, id: string): Promise<IvrFlow> {
    const rows = await this.prisma.$queryRawUnsafe<RawFlow[]>(
      `SELECT * FROM ivr_flows WHERE tenant_id = $1::uuid AND id = $2::uuid`,
      tenantId, id,
    );
    if (!rows.length) throw new NotFoundException(`flow ${id} not found`);
    return toFlow(rows[0]);
  }

  async createFlow(tenantId: string, projectId: string, input: {
    name: string;
    description?: string;
    isDefault?: boolean;
    tags?: string[];
    createdBy?: string;
  }): Promise<IvrFlow> {
    if (!/^[A-Za-z][\w\- ]{0,79}$/.test(input.name)) {
      throw new BadRequestException('invalid flow name');
    }
    const id = crypto.randomUUID();
    try {
      await this.prisma.$executeRawUnsafe(
        `INSERT INTO ivr_flows
          (id, tenant_id, project_id, name, description, is_default, tags, created_by)
         VALUES ($1::uuid,$2::uuid,$3::uuid,$4,$5,$6,$7::text[],$8)`,
        id, tenantId, projectId, input.name,
        input.description ?? null, input.isDefault ?? false,
        input.tags ?? [], input.createdBy ?? null,
      );
    } catch (err: any) {
      if (err?.code === 'P2010' || /duplicate/i.test(String(err?.message))) {
        throw new ConflictException(`flow named "${input.name}" already exists`);
      }
      throw err;
    }
    // If marked as default, clear the flag from any prior default.
    if (input.isDefault) await this.demoteOtherDefaults(tenantId, projectId, id);
    return this.getFlow(tenantId, id);
  }

  async deleteFlow(tenantId: string, id: string): Promise<void> {
    const result = await this.prisma.$executeRawUnsafe(
      `DELETE FROM ivr_flows WHERE tenant_id = $1::uuid AND id = $2::uuid`,
      tenantId, id,
    );
    if (result === 0) throw new NotFoundException(`flow ${id} not found`);
  }

  // ---------- Versions ----------------------------------------------------

  async listVersions(flowId: string): Promise<IvrFlowVersion[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawVersion[]>(
      `SELECT * FROM ivr_flow_versions WHERE flow_id = $1::uuid ORDER BY version DESC`,
      flowId,
    );
    return rows.map(toVersion);
  }

  async getVersion(id: string): Promise<IvrFlowVersion> {
    const rows = await this.prisma.$queryRawUnsafe<RawVersion[]>(
      `SELECT * FROM ivr_flow_versions WHERE id = $1::uuid`,
      id,
    );
    if (!rows.length) throw new NotFoundException(`flow version ${id} not found`);
    return toVersion(rows[0]);
  }

  async createDraft(flowId: string, definition: Record<string, unknown>, opts: {
    notes?: string;
    testCases?: unknown[];
    createdBy?: string;
  } = {}): Promise<IvrFlowVersion> {
    validateDefinition(definition);
    // Next version number.
    const [next] = await this.prisma.$queryRawUnsafe<{ next: number }[]>(
      `SELECT COALESCE(MAX(version), 0) + 1 AS next
         FROM ivr_flow_versions WHERE flow_id = $1::uuid`,
      flowId,
    );
    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO ivr_flow_versions
        (id, flow_id, version, status, definition, test_cases, notes, created_by)
       VALUES ($1::uuid,$2::uuid,$3,'DRAFT',$4::jsonb,$5::jsonb,$6,$7)`,
      id, flowId, next.next,
      JSON.stringify(definition),
      JSON.stringify(opts.testCases ?? []),
      opts.notes ?? null, opts.createdBy ?? null,
    );
    await this.prisma.$executeRawUnsafe(
      `UPDATE ivr_flows SET updated_at = now() WHERE id = $1::uuid`,
      flowId,
    );
    return this.getVersion(id);
  }

  // Publishing makes the version immutable and marks it as the live one.
  async publishVersion(flowId: string, versionId: string): Promise<IvrFlowVersion> {
    const v = await this.getVersion(versionId);
    if (v.flowId !== flowId) {
      throw new BadRequestException(`version ${versionId} does not belong to flow ${flowId}`);
    }
    if (v.status === 'ARCHIVED') {
      throw new BadRequestException('cannot publish an ARCHIVED version');
    }
    // Archive whatever was previously published; the rule is one PUBLISHED
    // version per flow at a time.
    await this.prisma.$executeRawUnsafe(
      `UPDATE ivr_flow_versions
         SET status = 'ARCHIVED'
       WHERE flow_id = $1::uuid AND status = 'PUBLISHED'`,
      flowId,
    );
    await this.prisma.$executeRawUnsafe(
      `UPDATE ivr_flow_versions
         SET status = 'PUBLISHED', published_at = now()
       WHERE id = $1::uuid`,
      versionId,
    );
    await this.prisma.$executeRawUnsafe(
      `UPDATE ivr_flows
         SET published_version_id = $1::uuid, updated_at = now()
       WHERE id = $2::uuid`,
      versionId, flowId,
    );
    return this.getVersion(versionId);
  }

  // ---------- Number binding ---------------------------------------------

  async bindNumber(senderId: string, tenantId: string, flowId: string): Promise<void> {
    await this.getFlow(tenantId, flowId); // validates ownership
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO ivr_number_bindings (sender_id, tenant_id, flow_id)
       VALUES ($1::uuid, $2::uuid, $3::uuid)
       ON CONFLICT (sender_id) DO UPDATE
         SET flow_id = EXCLUDED.flow_id, bound_at = now()`,
      senderId, tenantId, flowId,
    );
  }

  async unbindNumber(senderId: string): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `DELETE FROM ivr_number_bindings WHERE sender_id = $1::uuid`,
      senderId,
    );
  }

  // ---------- Session orchestration (called by voice dispatcher RPC) -----

  async startSession(input: {
    tenantId: string;
    projectId: string;
    flowId: string;
    callId: string;
    fromNumber?: string;
    toNumber?: string;
  }): Promise<IvrSession> {
    const flow = await this.getFlow(input.tenantId, input.flowId);
    if (!flow.publishedVersionId) {
      throw new BadRequestException(`flow ${input.flowId} has no published version`);
    }
    const v = await this.getVersion(flow.publishedVersionId);
    const startNode = (v.definition as any).start;
    if (!startNode || typeof startNode !== 'string') {
      throw new BadRequestException('flow definition is missing a "start" node');
    }
    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO ivr_sessions
        (id, tenant_id, project_id, flow_id, flow_version_id, call_id,
         from_number, to_number, current_node)
       VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6,$7,$8,$9)
       ON CONFLICT (call_id) DO NOTHING`,
      id, input.tenantId, input.projectId,
      input.flowId, flow.publishedVersionId,
      input.callId,
      input.fromNumber ?? null, input.toNumber ?? null,
      startNode,
    );
    return this.getSessionByCallId(input.callId);
  }

  async getSessionByCallId(callId: string): Promise<IvrSession> {
    const rows = await this.prisma.$queryRawUnsafe<RawSession[]>(
      `SELECT * FROM ivr_sessions WHERE call_id = $1`,
      callId,
    );
    if (!rows.length) throw new NotFoundException(`session for call ${callId} not found`);
    return toSession(rows[0]);
  }

  // Advance one step. The dispatcher calls this with whatever input it
  // gathered (DTMF digits, transcript). Returns the next node descriptor
  // so the dispatcher knows what verb to issue.
  async walk(callId: string, input: {
    digits?: string;
    transcript?: string;
    completedNode?: string;
  }): Promise<{
    session: IvrSession;
    nextNode: { name: string; def: Record<string, unknown> } | null;
    terminal: boolean;
  }> {
    const session = await this.getSessionByCallId(callId);
    if (session.status !== 'ACTIVE') {
      return { session, nextNode: null, terminal: true };
    }
    const v = await this.getVersion(session.flowVersionId);
    const nodes = (v.definition as any).nodes ?? {};
    const here = session.currentNode ?? (v.definition as any).start;
    const def = nodes[here];
    if (!def) {
      await this.completeSession(callId, 'FAILED');
      return { session, nextNode: null, terminal: true };
    }
    // Decide next node.
    let next: string | null = null;
    if (def.type === 'gather' && input.digits != null) {
      next = (def.branches?.[input.digits] ?? def.branches?._default ?? null) as string | null;
    } else if (def.type === 'recognize' && input.transcript != null) {
      // Cheap matcher: first branch whose `match` regex hits, else _default.
      for (const branch of def.branches ?? []) {
        if (new RegExp(branch.match, 'i').test(input.transcript)) {
          next = branch.next as string;
          break;
        }
      }
      next ??= (def.branches?._default ?? null) as string | null;
    } else {
      next = (def.next ?? null) as string | null;
    }
    // Record the step.
    const stepEntry = {
      at: new Date().toISOString(),
      from: here,
      to: next,
      input,
    };
    if (!next) {
      await this.completeSession(callId, 'COMPLETED', stepEntry);
      const finalSession = await this.getSessionByCallId(callId);
      return { session: finalSession, nextNode: null, terminal: true };
    }
    await this.prisma.$executeRawUnsafe(
      `UPDATE ivr_sessions
         SET current_node = $1,
             last_step_at = now(),
             steps = steps || $2::jsonb,
             variables = variables || $3::jsonb
       WHERE call_id = $4`,
      next, JSON.stringify([stepEntry]),
      JSON.stringify(input.digits ? { lastDigits: input.digits } : {}),
      callId,
    );
    const nextSession = await this.getSessionByCallId(callId);
    return {
      session: nextSession,
      nextNode: { name: next, def: nodes[next] ?? {} },
      terminal: false,
    };
  }

  async completeSession(callId: string, status: SessionStatus, lastStep?: unknown): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE ivr_sessions
         SET status = $1,
             completed_at = now(),
             last_step_at = now(),
             steps = CASE WHEN $2::jsonb IS NULL THEN steps ELSE steps || $2::jsonb END
       WHERE call_id = $3`,
      status,
      lastStep ? JSON.stringify([lastStep]) : null,
      callId,
    );
  }

  // ---------- Helpers ----------------------------------------------------

  private async demoteOtherDefaults(tenantId: string, projectId: string, keepId: string): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE ivr_flows
         SET is_default = FALSE
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid
         AND id <> $3::uuid AND is_default = TRUE`,
      tenantId, projectId, keepId,
    );
  }
}

// ---------- DSL validation -----------------------------------------------

const ALLOWED_NODE_TYPES = new Set([
  'say', 'play', 'gather', 'record', 'transfer', 'dial', 'recognize',
  'agent', 'webhook', 'hangup', 'noop',
]);

function validateDefinition(def: Record<string, unknown>): void {
  if (typeof def !== 'object' || def == null) {
    throw new BadRequestException('definition must be an object');
  }
  const start = (def as any).start;
  const nodes = (def as any).nodes;
  if (!start || typeof start !== 'string') {
    throw new BadRequestException('definition.start (string) is required');
  }
  if (!nodes || typeof nodes !== 'object') {
    throw new BadRequestException('definition.nodes (object) is required');
  }
  if (!(start in nodes)) {
    throw new BadRequestException(`definition.start "${start}" is not a defined node`);
  }
  for (const [name, raw] of Object.entries(nodes)) {
    const n = raw as any;
    if (!n.type || !ALLOWED_NODE_TYPES.has(n.type)) {
      throw new BadRequestException(`node "${name}" has unknown type "${n.type}"`);
    }
    // Cheap dangling-reference check.
    const refs: string[] = [];
    if (typeof n.next === 'string') refs.push(n.next);
    if (n.branches) {
      if (Array.isArray(n.branches)) {
        for (const b of n.branches) if (typeof b.next === 'string') refs.push(b.next);
      } else {
        for (const v of Object.values(n.branches)) if (typeof v === 'string') refs.push(v);
      }
    }
    for (const r of refs) {
      if (!(r in nodes)) {
        throw new BadRequestException(`node "${name}" references missing node "${r}"`);
      }
    }
  }
}

// ---------- Row mappers --------------------------------------------------

interface RawFlow {
  id: string; tenant_id: string; project_id: string;
  name: string; description: string | null;
  published_version_id: string | null; is_default: boolean;
  tags: string[]; created_at: Date; updated_at: Date;
}
function toFlow(r: RawFlow): IvrFlow {
  return {
    id: r.id, tenantId: r.tenant_id, projectId: r.project_id,
    name: r.name, description: r.description,
    publishedVersionId: r.published_version_id,
    isDefault: r.is_default,
    tags: r.tags ?? [],
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}

interface RawVersion {
  id: string; flow_id: string; version: number;
  status: VersionStatus; definition: Record<string, unknown>;
  test_cases: unknown[]; notes: string | null;
  created_at: Date; published_at: Date | null;
}
function toVersion(r: RawVersion): IvrFlowVersion {
  return {
    id: r.id, flowId: r.flow_id, version: r.version,
    status: r.status, definition: r.definition,
    testCases: r.test_cases ?? [], notes: r.notes,
    createdAt: r.created_at.toISOString(),
    publishedAt: r.published_at?.toISOString() ?? null,
  };
}

interface RawSession {
  id: string; tenant_id: string; project_id: string;
  flow_id: string; flow_version_id: string;
  call_id: string; from_number: string | null; to_number: string | null;
  status: SessionStatus; current_node: string | null;
  variables: Record<string, unknown>; steps: unknown[];
  started_at: Date; last_step_at: Date; completed_at: Date | null;
}
function toSession(r: RawSession): IvrSession {
  return {
    id: r.id, flowId: r.flow_id, flowVersionId: r.flow_version_id,
    callId: r.call_id, fromNumber: r.from_number, toNumber: r.to_number,
    status: r.status, currentNode: r.current_node,
    variables: r.variables ?? {}, steps: r.steps ?? [],
    startedAt: r.started_at.toISOString(),
    lastStepAt: r.last_step_at.toISOString(),
    completedAt: r.completed_at?.toISOString() ?? null,
  };
}
