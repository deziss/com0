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
    const project = await this.prisma.project.findFirst({
      where: { id: projectId, tenantId, deletedAt: null },
      select: { id: true, tenantId: true },
    });
    if (!project) throw new BadRequestException('project not found in tenant');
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
    const rows = await this.prisma.apiKey.findMany({
      where: { tenantId, projectId, revokedAt: null },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        name: true,
        prefix: true,
        permissions: true,
        ipAllowlist: true,
        lastUsedAt: true,
        lastUsedIp: true,
        expiresAt: true,
        createdAt: true,
      },
    });
    return rows;
  }

  @Delete(':id')
  @HttpCode(204)
  @Audit('api_key.revoke', { resourceType: 'ApiKey', resourceIdParam: 'id' })
  async revoke(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
  ) {
    const found = await this.prisma.apiKey.findFirst({ where: { id, tenantId, projectId } });
    if (!found) throw new BadRequestException('api key not found');
    await this.apiKeys.revoke(id);
  }
}
