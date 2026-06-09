// Team management — tenant-scoped membership.
//
// Members are existing User rows wired to a tenant via TenantMember. The
// invite flow:
//
//   1. Admin POSTs an email + role.
//   2. We look up an existing User by email; if absent we create a thin
//      one (password-less, must claim via email link in production).
//   3. Insert a TenantMember row with `acceptedAt = NULL` (pending).
//   4. Production sends a magic-link email; the local-dev path returns the
//      claim URL in the response so an admin can copy it.
//
// Role changes and removals are straightforward updates; we never delete a
// User on remove (other tenants may still reference them).

import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { IsEmail, IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../common/prisma.service.js';
import { Audit } from '../audit/audit.interceptor.js';
import { InviteService } from '../invites/invite.service.js';

const ROLES = ['SUPERADMIN', 'ADMIN', 'DEVELOPER', 'OPERATOR', 'VIEWER', 'BILLING'] as const;
type Role = (typeof ROLES)[number];

class InviteDto {
  @IsEmail() email!: string;
  @IsIn(ROLES) role!: Role;
  @IsOptional() @IsString() @MaxLength(120) fullName?: string;
}

class RoleDto {
  @IsIn(ROLES) role!: Role;
}

@ApiTags('team')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/team')
export class TeamController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cfg: ConfigService,
    private readonly invites: InviteService,
  ) {}

  @Get()
  list(@Param('tenantId') tenantId: string) {
    return this.prisma.$queryRawUnsafe(
      `SELECT m.*,
              jsonb_build_object(
                'id', u.id,
                'email', u.email,
                'fullName', u.full_name,
                'avatarUrl', u.avatar_url,
                'lastLoginAt', u.last_login_at,
                'createdAt', u.created_at
              ) AS user
       FROM tenant_members m
       JOIN users u ON u.id = m.user_id
       WHERE m.tenant_id = $1::uuid
       ORDER BY m.created_at ASC`,
      tenantId,
    );
  }

  @Post('invites')
  @Audit('team.invite', { resourceType: 'TenantMember' })
  @ApiOperation({
    summary:
      'Invite a user to the tenant. Returns the membership row + a claim URL ' +
      'in dev mode so an admin can hand it over without setting up email.',
  })
  async invite(@Param('tenantId') tenantId: string, @Body() dto: InviteDto) {
    const tenantRows = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM tenants WHERE id = $1::uuid LIMIT 1`,
      tenantId,
    );
    if (!tenantRows[0]) throw new BadRequestException('tenant not found');

    let userRows = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM users WHERE email = $1 LIMIT 1`,
      dto.email,
    );
    let userId = userRows[0]?.id;
    if (!userId) {
      const inserted = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
        `INSERT INTO users (email, full_name, email_verified)
         VALUES ($1, $2, FALSE) RETURNING id`,
        dto.email, dto.fullName,
      );
      userId = inserted[0]!.id;
    }
    const existing = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM tenant_members WHERE tenant_id = $1::uuid AND user_id = $2::uuid LIMIT 1`,
      tenantId, userId,
    );
    if (existing[0]) throw new BadRequestException('user already in this tenant');

    const memberRows = await this.prisma.$queryRawUnsafe<Record<string, unknown>[]>(
      `WITH inserted AS (
         INSERT INTO tenant_members (tenant_id, user_id, role)
         VALUES ($1::uuid, $2::uuid, $3::"MemberRole")
         RETURNING *
       )
       SELECT i.*,
              jsonb_build_object('id', u.id, 'email', u.email, 'fullName', u.full_name) AS user
       FROM inserted i JOIN users u ON u.id = i.user_id`,
      tenantId, userId, dto.role,
    );
    const member = memberRows[0];

    // Mint a real claim token. Production sends this URL via the email
    // channel; in dev we hand it back so an admin can copy-paste.
    const issued = await this.invites.issueForMember(tenantId, userId);
    return { member, claimUrl: issued.url, expiresAt: issued.expiresAt };
  }

  @Patch(':userId/role')
  @Audit('team.role_change', { resourceType: 'TenantMember', resourceIdParam: 'userId' })
  async changeRole(
    @Param('tenantId') tenantId: string,
    @Param('userId') userId: string,
    @Body() dto: RoleDto,
  ) {
    const foundRows = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM tenant_members WHERE tenant_id = $1::uuid AND user_id = $2::uuid LIMIT 1`,
      tenantId, userId,
    );
    if (!foundRows[0]) throw new BadRequestException('member not found');
    const updated = await this.prisma.$queryRawUnsafe(
      `UPDATE tenant_members SET role = $3::"MemberRole", updated_at = now()
       WHERE tenant_id = $1::uuid AND user_id = $2::uuid
       RETURNING *`,
      tenantId, userId, dto.role,
    );
    return (updated as unknown[])[0];
  }

  @Delete(':userId')
  @HttpCode(204)
  @Audit('team.remove', { resourceType: 'TenantMember', resourceIdParam: 'userId' })
  async remove(@Param('tenantId') tenantId: string, @Param('userId') userId: string) {
    const remainingRows = await this.prisma.$queryRawUnsafe<{ n: bigint }[]>(
      `SELECT COUNT(*)::bigint AS n FROM tenant_members
       WHERE tenant_id = $1::uuid AND role = 'SUPERADMIN'`,
      tenantId,
    );
    const remaining = Number(remainingRows[0]?.n ?? 0n);
    const targetRows = await this.prisma.$queryRawUnsafe<{ role: string }[]>(
      `SELECT role FROM tenant_members WHERE tenant_id = $1::uuid AND user_id = $2::uuid LIMIT 1`,
      tenantId, userId,
    );
    const target = targetRows[0];
    if (!target) throw new BadRequestException('member not found');
    if (target.role === 'SUPERADMIN' && remaining <= 1) {
      throw new BadRequestException('cannot remove the last SUPERADMIN');
    }
    await this.prisma.$executeRawUnsafe(
      `DELETE FROM tenant_members WHERE tenant_id = $1::uuid AND user_id = $2::uuid`,
      tenantId, userId,
    );
  }

  @Post(':userId/resend-invite')
  @Audit('team.resend_invite', { resourceType: 'TenantMember', resourceIdParam: 'userId' })
  @ApiOperation({ summary: 'Resend an invitation to a pending member. Returns new claimUrl.' })
  async resendInvite(
    @Param('tenantId') tenantId: string,
    @Param('userId') userId: string,
  ) {
    const issued = await this.invites.issueForMember(tenantId, userId);
    return { claimUrl: issued.url, expiresAt: issued.expiresAt };
  }
}
