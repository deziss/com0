import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { IsArray, IsIn, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { ApiKeyService } from './api-key.service.js';
import { PrismaService } from '../common/prisma.service.js';
import { Audit } from '../audit/audit.interceptor.js';
import { StepUp } from '../step-up-auth/step-up.guard.js';

class CreateApiKeyDto {
  @IsString() @MinLength(2) @MaxLength(80) name!: string;
  @IsOptional() @IsArray() @IsString({ each: true }) permissions?: string[];
  @IsOptional() @IsIn(['live', 'test']) env?: 'live' | 'test';
}

@ApiTags('api-keys')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/api-keys')
export class ApiKeyController {
  constructor(
    private readonly apiKeys: ApiKeyService,
    private readonly prisma: PrismaService,
  ) {}

  @Post()
  @Audit('api_key.create', { resourceType: 'ApiKey' })
  @ApiOperation({
    summary: 'Mint a new API key. Plaintext secret is returned ONCE here — store it immediately.',
  })
  async create(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: CreateApiKeyDto,
  ) {
    const rows = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM projects
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND deleted_at IS NULL LIMIT 1`,
      projectId, tenantId,
    );
    if (!rows[0]) throw new BadRequestException('project not found in tenant');
    return this.apiKeys.create({
      tenantId,
      projectId,
      name: dto.name,
      permissions: dto.permissions ?? [],
      env: dto.env,
    });
  }

  @Get()
  async list(@Param('tenantId') tenantId: string, @Param('projectId') projectId: string) {
    return this.prisma.$queryRawUnsafe(
      `SELECT id, name, key_prefix AS prefix, scopes AS permissions,
              ip_allowlist AS "ipAllowlist", last_used_at AS "lastUsedAt",
              last_used_ip AS "lastUsedIp", expires_at AS "expiresAt",
              created_at AS "createdAt"
       FROM api_keys
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid AND NOT revoked
       ORDER BY created_at DESC`,
      tenantId, projectId,
    );
  }

  @Delete(':id')
  @HttpCode(204)
  @StepUp('api_key.revoke', { resourceFrom: 'params.id', type: 'ApiKey' })
  @Audit('api_key.revoke', { resourceType: 'ApiKey', resourceIdParam: 'id' })
  async revoke(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
  ) {
    const foundRows = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM api_keys
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND project_id = $3::uuid LIMIT 1`,
      id, tenantId, projectId,
    );
    if (!foundRows[0]) throw new BadRequestException('api key not found');
    await this.apiKeys.revoke(id);
  }
}
