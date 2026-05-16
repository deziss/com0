import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';
import { Audit } from '../audit/audit.interceptor.js';

interface MemberRow {
  id: string;
  tenant_id: string;
  user_id: string;
  role: string;
  accepted_at: Date | null;
  last_active_at: Date | null;
  created_at: Date;
}

interface TeamRow {
  id: string;
  tenant_id: string;
  project_id: string;
  name: string;
  description: string | null;
  timezone: string | null;
  is_default: boolean;
  created_at: Date;
  updated_at: Date;
}

const ROLES = ['SUPERADMIN', 'ADMIN', 'DEVELOPER', 'OPERATOR', 'VIEWER', 'BILLING'] as const;

@Injectable()
export class TeamService {
  constructor(private readonly prisma: PrismaService) {}

  listMembers(tenantId: string) {
    return this.prisma.$queryRawUnsafe<MemberRow[]>(
      `SELECT tm.*, u.email, u.full_name, u.avatar_url, u.last_login_at
       FROM   tenant_members tm
       JOIN   users u ON u.id = tm.user_id
       WHERE  tm.tenant_id = $1
       ORDER  BY tm.created_at ASC`,
      tenantId,
    );
  }

  @Audit('team.invite', { resourceType: 'TenantMember' })
  async inviteMember(
    tenantId: string,
    dto: { email: string; role: string; fullName?: string },
  ) {
    if (!ROLES.includes(dto.role as any)) {
      throw new BadRequestException(`invalid role: ${dto.role}`);
    }

    // Upsert the user by email
    const [user] = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `INSERT INTO users (email, full_name)
       VALUES ($1, $2)
       ON CONFLICT (email) DO UPDATE SET full_name = COALESCE(EXCLUDED.full_name, users.full_name)
       RETURNING id`,
      dto.email.toLowerCase(),
      dto.fullName ?? null,
    );

    // Check for existing membership
    const [existing] = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM tenant_members WHERE tenant_id = $1 AND user_id = $2`,
      tenantId,
      user.id,
    );
    if (existing) throw new BadRequestException('user already in this tenant');

    const [member] = await this.prisma.$queryRawUnsafe<MemberRow[]>(
      `INSERT INTO tenant_members (tenant_id, user_id, role)
       VALUES ($1, $2, $3)
       RETURNING *`,
      tenantId,
      user.id,
      dto.role,
    );
    return { member, userId: user.id };
  }

  @Audit('team.accept_invite', { resourceType: 'TenantMember' })
  async acceptInvite(tenantId: string, userId: string) {
    const [row] = await this.prisma.$queryRawUnsafe<MemberRow[]>(
      `UPDATE tenant_members
       SET accepted_at = now(), updated_at = now()
       WHERE tenant_id = $1 AND user_id = $2 AND accepted_at IS NULL
       RETURNING *`,
      tenantId,
      userId,
    );
    if (!row) throw new BadRequestException('pending invite not found');
    return row;
  }

  @Audit('team.role_change', { resourceType: 'TenantMember', resourceIdParam: 'userId' })
  async changeRole(tenantId: string, userId: string, newRole: string) {
    if (!ROLES.includes(newRole as any)) {
      throw new BadRequestException(`invalid role: ${newRole}`);
    }
    const [row] = await this.prisma.$queryRawUnsafe<MemberRow[]>(
      `UPDATE tenant_members
       SET role = $3, updated_at = now()
       WHERE tenant_id = $1 AND user_id = $2
       RETURNING *`,
      tenantId,
      userId,
      newRole,
    );
    if (!row) throw new BadRequestException('member not found');
    return row;
  }

  @Audit('team.remove', { resourceType: 'TenantMember', resourceIdParam: 'userId' })
  async removeMember(tenantId: string, userId: string) {
    // Guard: cannot remove the last SUPERADMIN
    const [adminCount] = await this.prisma.$queryRawUnsafe<{ cnt: bigint }[]>(
      `SELECT COUNT(*)::bigint AS cnt
       FROM tenant_members
       WHERE tenant_id = $1 AND role = 'SUPERADMIN'`,
      tenantId,
    );
    const [target] = await this.prisma.$queryRawUnsafe<{ role: string }[]>(
      `SELECT role FROM tenant_members WHERE tenant_id = $1 AND user_id = $2`,
      tenantId,
      userId,
    );
    if (!target) throw new BadRequestException('member not found');
    if (target.role === 'SUPERADMIN' && Number(adminCount.cnt) <= 1) {
      throw new BadRequestException('cannot remove the last SUPERADMIN');
    }
    await this.prisma.$executeRawUnsafe(
      `DELETE FROM tenant_members WHERE tenant_id = $1 AND user_id = $2`,
      tenantId,
      userId,
    );
  }

  recordActivity(tenantId: string, userId: string) {
    return this.prisma.$executeRawUnsafe(
      `UPDATE tenant_members SET last_active_at = now()
       WHERE tenant_id = $1 AND user_id = $2`,
      tenantId,
      userId,
    );
  }

  // ---------- Agent teams ------------------------------------------------

  listTeams(tenantId: string, projectId: string) {
    return this.prisma.$queryRawUnsafe<TeamRow[]>(
      `SELECT at.*, COUNT(atm.user_id)::int AS member_count
       FROM   agent_teams at
       LEFT JOIN agent_team_members atm ON atm.team_id = at.id
       WHERE  at.tenant_id = $1 AND at.project_id = $2 AND at.deleted_at IS NULL
       GROUP  BY at.id
       ORDER  BY at.created_at ASC`,
      tenantId,
      projectId,
    );
  }

  @Audit('team.create_agent_team', { resourceType: 'AgentTeam' })
  async createTeam(
    tenantId: string,
    projectId: string,
    dto: { name: string; description?: string; timezone?: string; isDefault?: boolean },
  ) {
    if (dto.isDefault) {
      // Unset previous default
      await this.prisma.$executeRawUnsafe(
        `UPDATE agent_teams SET is_default = FALSE, updated_at = now()
         WHERE tenant_id = $1 AND project_id = $2 AND is_default`,
        tenantId,
        projectId,
      );
    }
    const [team] = await this.prisma.$queryRawUnsafe<TeamRow[]>(
      `INSERT INTO agent_teams (tenant_id, project_id, name, description, timezone, is_default)
       VALUES ($1,$2,$3,$4,$5,$6)
       RETURNING *`,
      tenantId,
      projectId,
      dto.name,
      dto.description ?? null,
      dto.timezone ?? null,
      dto.isDefault ?? false,
    );
    return team;
  }

  @Audit('team.add_agent_team_member', { resourceType: 'AgentTeamMember' })
  async addTeamMember(teamId: string, userId: string, role = 'MEMBER') {
    const [row] = await this.prisma.$queryRawUnsafe<{ team_id: string }[]>(
      `INSERT INTO agent_team_members (team_id, user_id, role)
       VALUES ($1,$2,$3)
       ON CONFLICT (team_id, user_id) DO UPDATE SET role = EXCLUDED.role
       RETURNING team_id`,
      teamId,
      userId,
      role,
    );
    return row;
  }

  removeTeamMember(teamId: string, userId: string) {
    return this.prisma.$executeRawUnsafe(
      `DELETE FROM agent_team_members WHERE team_id = $1 AND user_id = $2`,
      teamId,
      userId,
    );
  }

  @Audit('team.delete_agent_team', { resourceType: 'AgentTeam', resourceIdParam: 'teamId' })
  async deleteTeam(tenantId: string, projectId: string, teamId: string) {
    const [row] = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `UPDATE agent_teams
       SET deleted_at = now(), updated_at = now()
       WHERE id = $1 AND tenant_id = $2 AND project_id = $3 AND deleted_at IS NULL
       RETURNING id`,
      teamId,
      tenantId,
      projectId,
    );
    if (!row) throw new BadRequestException('team not found');
  }

  async memberStats(tenantId: string) {
    const [row] = await this.prisma.$queryRawUnsafe<
      Array<{ role: string; total: bigint; pending: bigint }>
    >(
      `SELECT role,
              COUNT(*)::bigint                                     AS total,
              SUM(CASE WHEN accepted_at IS NULL THEN 1 ELSE 0 END)::bigint AS pending
       FROM   tenant_members
       WHERE  tenant_id = $1
       GROUP  BY role
       ORDER  BY role`,
      tenantId,
    );
    return row;
  }
}
