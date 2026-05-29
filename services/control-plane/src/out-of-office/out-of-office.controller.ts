import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  IsBoolean,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Min,
} from 'class-validator';
import { OutOfOfficeService, type BusinessHours } from './out-of-office.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class UpsertConfigDto {
  @IsString() channel!: string;
  @IsOptional() @IsBoolean() enabled?: boolean;
  @IsOptional() @IsObject() businessHoursJson?: BusinessHours;
  @IsOptional() @IsString() timezone?: string;
  @IsOptional() @IsUUID() templateId?: string;
  @IsOptional() @IsString() plainBody?: string;
  @IsOptional() @IsUUID() holidayTemplateId?: string;
  @IsOptional() @IsString() holidayPlainBody?: string;
  @IsOptional() @IsInt() @Min(0) dedupeWindowMinutes?: number;
}

class EvaluateDto {
  @IsString() channel!: string;
  @IsUUID() conversationId!: string;
}

@ApiTags('out-of-office')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/out-of-office')
export class OutOfOfficeController {
  constructor(private readonly ooo: OutOfOfficeService) {}

  @Get()
  list(@Param('tenantId') tenantId: string, @Param('projectId') projectId: string) {
    return this.ooo.listForProject({ tenantId, projectId });
  }

  @Post()
  @Audit('out_of_office.upsert', { resourceType: 'OutOfOfficeConfig' })
  upsert(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: UpsertConfigDto,
  ) {
    return this.ooo.upsertConfig({ tenantId, projectId, ...dto });
  }

  @Delete(':id')
  @Audit('out_of_office.delete', { resourceType: 'OutOfOfficeConfig' })
  remove(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.ooo.deleteConfig({ tenantId, configId: id });
  }

  @Post('evaluate')
  @ApiOperation({
    summary:
      'Inbound pipeline asks: "should I auto-reply to this conversation?" ' +
      'Returns the body to send (or null) and applies dedupe so a customer ' +
      'with rapid-fire messages gets one OOO ack, not five.',
  })
  evaluate(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: EvaluateDto,
  ) {
    return this.ooo.evaluate({
      tenantId,
      projectId,
      ...dto,
    });
  }
}
