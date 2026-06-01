import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';

const VALID_STATUSES = ['ONLINE', 'BUSY', 'AWAY', 'OFFLINE', 'DO_NOT_DISTURB'] as const;

@Injectable()
export class AgentAvailabilityService {
  constructor(private readonly prisma: PrismaService) {}

  // ── Availability ──────────────────────────────────────────────────────────

  async setStatus(agentId: string, projectId: string, input: {
    status: string; statusMessage?: string; channelMask?: string[]; maxConcurrent?: number;
  }) {
    if (!VALID_STATUSES.includes(input.status as any)) {
      throw new BadRequestException(`Invalid status: ${input.status}`);
    }
    const current = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT status FROM agent_availability WHERE agent_id = $1`, agentId,
    );
    const fromStatus = current[0]?.status ?? 'OFFLINE';

    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `INSERT INTO agent_availability
         (agent_id, project_id, status, status_message, channel_mask, max_concurrent,
          status_set_at, last_active_at)
       VALUES ($1,$2,$3,$4,$5,$6,now(),now())
       ON CONFLICT (agent_id) DO UPDATE
         SET status         = EXCLUDED.status,
             status_message = EXCLUDED.status_message,
             channel_mask   = COALESCE(EXCLUDED.channel_mask, agent_availability.channel_mask),
             max_concurrent = COALESCE(EXCLUDED.max_concurrent, agent_availability.max_concurrent),
             status_set_at  = now(),
             last_active_at = now(),
             updated_at     = now()
       RETURNING *`,
      agentId, projectId, input.status, input.statusMessage ?? null,
      input.channelMask ?? null, input.maxConcurrent ?? null,
    );

    if (fromStatus !== input.status) {
      await this.prisma.$executeRawUnsafe(
        `INSERT INTO agent_availability_log (agent_id, project_id, from_status, to_status)
         VALUES ($1,$2,$3,$4)`,
        agentId, projectId, fromStatus, input.status,
      );
    }
    return row;
  }

  async getStatus(agentId: string) {
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT a.*, (
                SELECT COUNT(*) FROM conversation_assignments ca
                 WHERE ca.agent_id = $1 AND ca.unassigned_at IS NULL
               )::int AS active_conversations
         FROM agent_availability a WHERE a.agent_id = $1`,
      agentId,
    );
    if (!row) throw new NotFoundException('Agent availability not found');
    return row;
  }

  async listOnlineAgents(projectId: string, channel?: string) {
    return this.prisma.$queryRawUnsafe<any[]>(
      `SELECT a.agent_id, a.status, a.status_message, a.channel_mask,
              a.max_concurrent, a.active_count, a.last_active_at,
              COALESCE(s.skill_arr, '{}') AS skills
         FROM agent_availability a
    LEFT JOIN LATERAL (
               SELECT ARRAY_AGG(skill ORDER BY level DESC) AS skill_arr
                 FROM agent_assigned_skills
                WHERE agent_id = a.agent_id AND project_id = a.project_id
              ) s ON true
        WHERE a.project_id = $1
          AND a.status IN ('ONLINE','BUSY')
          AND ($2::text IS NULL OR $2 = ANY(a.channel_mask))
        ORDER BY a.active_count ASC, a.last_active_at ASC`,
      projectId, channel ?? null,
    );
  }

  async heartbeat(agentId: string) {
    await this.prisma.$executeRawUnsafe(
      `UPDATE agent_availability SET last_active_at = now() WHERE agent_id = $1`, agentId,
    );
  }

  async sweepStaleAgents(staleMinutes = 5) {
    const result = await this.prisma.$executeRawUnsafe(
      `UPDATE agent_availability
          SET status = 'OFFLINE', updated_at = now()
        WHERE status != 'OFFLINE'
          AND last_active_at < now() - ($1 || ' minutes')::interval`,
      String(staleMinutes),
    );
    return { markedOffline: result };
  }

  // ── Skills ────────────────────────────────────────────────────────────────

  async listSkills(agentId: string, projectId: string) {
    return this.prisma.$queryRawUnsafe<any[]>(
      `SELECT id, skill, level, created_at FROM agent_assigned_skills
        WHERE agent_id = $1 AND project_id = $2 ORDER BY skill`,
      agentId, projectId,
    );
  }

  async upsertSkill(agentId: string, projectId: string, skill: string, level: number) {
    if (level < 1 || level > 5) throw new BadRequestException('Skill level must be 1–5');
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `INSERT INTO agent_assigned_skills (agent_id, project_id, skill, level)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (agent_id, project_id, skill) DO UPDATE SET level = EXCLUDED.level
       RETURNING *`,
      agentId, projectId, skill, level,
    );
    return row;
  }

  async removeSkill(agentId: string, projectId: string, skill: string) {
    await this.prisma.$executeRawUnsafe(
      `DELETE FROM agent_assigned_skills WHERE agent_id = $1 AND project_id = $2 AND skill = $3`,
      agentId, projectId, skill,
    );
  }

  // ── Conversation assignments ───────────────────────────────────────────────

  async assign(projectId: string, input: {
    conversationId: string; agentId: string; assignedBy?: string; channel?: string;
  }) {
    await this.prisma.$executeRawUnsafe(
      `UPDATE conversation_assignments
          SET unassigned_at = now(), unassign_reason = 'TRANSFERRED'
        WHERE conversation_id = $1 AND unassigned_at IS NULL`,
      input.conversationId,
    );
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `INSERT INTO conversation_assignments
         (project_id, conversation_id, agent_id, assigned_by, channel)
       VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      projectId, input.conversationId, input.agentId,
      input.assignedBy ?? null, input.channel ?? null,
    );
    await this.prisma.$executeRawUnsafe(
      `UPDATE agent_availability
          SET active_count = active_count + 1, updated_at = now()
        WHERE agent_id = $1`,
      input.agentId,
    );
    return row;
  }

  async unassign(conversationId: string, reason = 'MANUAL') {
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `UPDATE conversation_assignments
          SET unassigned_at = now(), unassign_reason = $2
        WHERE conversation_id = $1 AND unassigned_at IS NULL
        RETURNING agent_id`,
      conversationId, reason,
    );
    if (row) {
      await this.prisma.$executeRawUnsafe(
        `UPDATE agent_availability
            SET active_count = GREATEST(0, active_count - 1), updated_at = now()
          WHERE agent_id = $1`,
        row.agent_id,
      );
    }
  }

  async getAssignment(conversationId: string) {
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT * FROM conversation_assignments
        WHERE conversation_id = $1 AND unassigned_at IS NULL`,
      conversationId,
    );
    return row ?? null;
  }

  async availabilityStats(projectId: string) {
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT
         COUNT(*) FILTER (WHERE status = 'ONLINE')          AS online,
         COUNT(*) FILTER (WHERE status = 'BUSY')            AS busy,
         COUNT(*) FILTER (WHERE status = 'AWAY')            AS away,
         COUNT(*) FILTER (WHERE status = 'OFFLINE')         AS offline,
         COUNT(*) FILTER (WHERE status = 'DO_NOT_DISTURB')  AS do_not_disturb,
         SUM(active_count)                                  AS total_active_convs,
         SUM(max_concurrent)                                AS total_capacity
       FROM agent_availability WHERE project_id = $1`,
      projectId,
    );
    return row;
  }
}
