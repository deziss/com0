import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsEmail,
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import type { Request } from 'express';
import { ScheduledReportsService, type ReportSection } from './scheduled-reports.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreateDto {
  @IsString() @MaxLength(120) name!: string;
  @IsString() @MaxLength(120) cronExpr!: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(50) @IsEmail({}, { each: true })
  recipients!: string[];
  @IsOptional()
  @IsArray()
  @IsIn(['volume', 'deliverability', 'top_failures', 'cost', 'sla', 'agents', 'security'], { each: true })
  sections?: ReportSection[];
}

class ToggleDto {
  @IsBoolean() enabled!: boolean;
}

@ApiTags('scheduled-reports')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/scheduled-reports')
export class ScheduledReportsController {
  constructor(private readonly reports: ScheduledReportsService) {}

  @Get()
  list(@Param('tenantId') tenantId: string, @Param('projectId') projectId: string) {
    return this.reports.list(tenantId, projectId);
  }

  @Post()
  @Audit('scheduled_report.create', { resourceType: 'ScheduledReport' })
  @ApiOperation({
    summary:
      'Create a digest schedule. Cron expressions are vanilla 5-field UTC. The render worker ' +
      'consults sections to decide what tiles to include; the email is mailed via the same ' +
      'dispatcher path as transactional mail.',
  })
  create(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: CreateDto,
  ) {
    const user = req.user as { id: string };
    return this.reports.create({ tenantId, projectId, ...dto, createdBy: user.id });
  }

  @Patch(':id')
  @Audit('scheduled_report.toggle', { resourceType: 'ScheduledReport' })
  toggle(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: ToggleDto,
  ) {
    return this.reports.toggle(tenantId, id, dto.enabled);
  }

  @Delete(':id')
  @HttpCode(204)
  @Audit('scheduled_report.delete', { resourceType: 'ScheduledReport' })
  async remove(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    await this.reports.remove(tenantId, id);
  }

  @Get(':id/deliveries')
  @ApiOperation({
    summary:
      'Replay log — every digest we have rendered + delivered for this schedule. Backs the ' +
      '"resend last week\'s report" button.',
  })
  deliveries(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.reports.deliveriesFor(tenantId, id);
  }
}
