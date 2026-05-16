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
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { ArrayMinSize, IsArray, IsBoolean, IsIn, IsObject, IsOptional, IsString, IsUrl, MaxLength, MinLength } from 'class-validator';
import { WebhookService } from './webhook.service.js';
import { PrismaService } from '../common/prisma.service.js';

class CreateWebhookDto {
  @IsString() @MinLength(2) @MaxLength(80) name!: string;
  @IsUrl({ require_tld: false, require_protocol: true }) url!: string;
  @IsArray() @ArrayMinSize(1) @IsString({ each: true }) topics!: string[];
  @IsOptional() @IsIn(['JSON', 'CLOUDEVENTS']) format?: 'JSON' | 'CLOUDEVENTS';
  @IsOptional() @IsObject() headers?: Record<string, string>;
}

class UpdateWebhookDto {
  @IsOptional() @IsUrl({ require_tld: false, require_protocol: true }) url?: string;
  @IsOptional() @IsArray() @IsString({ each: true }) topics?: string[];
  @IsOptional() @IsBoolean() enabled?: boolean;
  @IsOptional() @IsObject() headers?: Record<string, string>;
}

@ApiTags('webhooks')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/webhooks')
export class WebhookController {
  constructor(
    private readonly webhooks: WebhookService,
    private readonly prisma: PrismaService,
  ) {}

  @Post()
  @ApiOperation({ summary: 'Create a webhook. signingSecret returned ONCE — copy it.' })
  async create(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: CreateWebhookDto,
  ) {
    const rows = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM projects
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND deleted_at IS NULL LIMIT 1`,
      projectId, tenantId,
    );
    if (!rows[0]) throw new BadRequestException('project not found in tenant');
    const webhook = await this.webhooks.create({
      tenantId,
      projectId,
      name: dto.name,
      url: dto.url,
      topics: dto.topics,
      format: dto.format,
      headers: dto.headers,
    });
    return webhook;
  }

  @Get()
  list(@Param('tenantId') tenantId: string, @Param('projectId') projectId: string) {
    return this.webhooks.list(tenantId, projectId);
  }

  @Patch(':id')
  update(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
    @Body() dto: UpdateWebhookDto,
  ) {
    return this.webhooks.update(tenantId, projectId, id, dto);
  }

  @Post(':id/rotate-secret')
  rotate(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
  ) {
    return this.webhooks.rotateSecret(tenantId, projectId, id);
  }

  @Delete(':id')
  @HttpCode(204)
  async remove(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
  ) {
    await this.webhooks.delete(tenantId, projectId, id);
  }

  @Get(':id/deliveries')
  deliveries(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
    @Query('limit') limit?: string,
  ) {
    const n = limit ? Math.min(Math.max(Number(limit), 1), 200) : 50;
    return this.webhooks.listDeliveries(tenantId, projectId, id, n);
  }

  @Post('deliveries/:deliveryId/replay')
  replay(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('deliveryId') deliveryId: string,
  ) {
    return this.webhooks.replayDelivery(tenantId, projectId, deliveryId);
  }
}
