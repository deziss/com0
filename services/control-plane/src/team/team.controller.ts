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
    return this.prisma.tenantMember.findMany({
      where: { tenantId },
      orderBy: { createdAt: 'asc' },
      include: {
        user: {
          select: {
            id: true,
            email: true,
            fullName: true,
            avatarUrl: true,
            lastLoginAt: true,
            createdAt: true,
          },
        },
      },
    });
  }

  @Post('invites')
  @Audit('team.invite', { resourceType: 'TenantMember' })
  @ApiOperation({
    summary:
      'Invite a user to the tenant. Returns the membership row + a claim URL ' +
      'in dev mode so an admin can hand it over without setting up email.',
  })
  async invite(@Param('tenantId') tenantId: string, @Body() dto: InviteDto) {
    const tenant = await this.prisma.tenant.findUnique({ where: { id: tenantId } });
    if (!tenant) throw new BadRequestException('tenant not found');

    let user = await this.prisma.user.findUnique({ where: { email: dto.email } });
    if (!user) {
      user = await this.prisma.user.create({
        data: { email: dto.email, fullName: dto.fullName, emailVerified: false },
      });
    }
    const existing = await this.prisma.tenantMember.findUnique({
      where: { tenantId_userId: { tenantId, userId: user.id } },
    });
    if (existing) throw new BadRequestException('user already in this tenant');

    const member = await this.prisma.tenantMember.create({
      data: { tenantId, userId: user.id, role: dto.role },
      include: { user: { select: { id: true, email: true, fullName: true } } },
    });

    // Mint a real claim token. Production sends this URL via the email
    // channel; in dev we hand it back so an admin can copy-paste.
    const issued = await this.invites.issueForMember(tenantId, user.id);
    return { member, claimUrl: issued.url, expiresAt: issued.expiresAt };
  }

  @Patch(':userId/role')
  @Audit('team.role_change', { resourceType: 'TenantMember', resourceIdParam: 'userId' })
  async changeRole(
    @Param('tenantId') tenantId: string,
    @Param('userId') userId: string,
    @Body() dto: RoleDto,
  ) {
    const found = await this.prisma.tenantMember.findUnique({
      where: { tenantId_userId: { tenantId, userId } },
    });
    if (!found) throw new BadRequestException('member not found');
    return this.prisma.tenantMember.update({
      where: { tenantId_userId: { tenantId, userId } },
      data: { role: dto.role },
    });
  }

  @Delete(':userId')
  @HttpCode(204)
  @Audit('team.remove', { resourceType: 'TenantMember', resourceIdParam: 'userId' })
  async remove(@Param('tenantId') tenantId: string, @Param('userId') userId: string) {
    const remaining = await this.prisma.tenantMember.count({
      where: { tenantId, role: 'SUPERADMIN' },
    });
    const target = await this.prisma.tenantMember.findUnique({
      where: { tenantId_userId: { tenantId, userId } },
    });
    if (!target) throw new BadRequestException('member not found');
    if (target.role === 'SUPERADMIN' && remaining <= 1) {
      throw new BadRequestException('cannot remove the last SUPERADMIN');
    }
    await this.prisma.tenantMember.delete({
      where: { tenantId_userId: { tenantId, userId } },
    });
  }
}
