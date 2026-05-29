import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  IsArray,
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
} from 'class-validator';
import type { Request } from 'express';
import {
  DlpScannerService,
  type DlpAction,
  type DlpKind,
} from './dlp-scanner.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreateRuleDto {
  @IsString() name!: string;
  @IsString() pattern!: string;
  @IsIn(['PAN', 'SSN', 'AWS_KEY', 'JWT_SECRET', 'API_KEY', 'EMAIL', 'PHONE', 'PASSPORT', 'NHS', 'SIN', 'CUSTOM'])
  kind!: DlpKind;
  @IsIn(['ALLOW', 'REDACT', 'BLOCK']) action!: DlpAction;
  @IsOptional() @IsArray() channels?: string[];
  @IsOptional() @IsArray() trustedRecipients?: string[];
}

class ToggleDto {
  @IsBoolean() enabled!: boolean;
}

class ScanDto {
  @IsString() channel!: string;
  @IsString() body!: string;
  @IsOptional() @IsString() recipient?: string;
  @IsOptional() @IsUUID() messageId?: string;
}

@ApiTags('dlp-scanner')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/dlp')
export class DlpScannerController {
  constructor(private readonly dlp: DlpScannerService) {}

  @Get('rules')
  listRules(@Param('tenantId') tenantId: string) {
    return this.dlp.list(tenantId);
  }

  @Post('rules')
  @Audit('dlp.rule.create', { resourceType: 'DlpRule' })
  createRule(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Body() dto: CreateRuleDto,
  ) {
    const user = req.user as { id: string };
    return this.dlp.createRule({ tenantId, ...dto, createdBy: user.id });
  }

  @Post('rules/:id/toggle')
  @Audit('dlp.rule.toggle', { resourceType: 'DlpRule' })
  toggleRule(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: ToggleDto,
  ) {
    return this.dlp.setEnabled({ tenantId, ruleId: id, enabled: dto.enabled });
  }

  @Post('scan')
  @ApiOperation({
    summary:
      'Hot-path scan for the messaging pipeline. Returns the resolved ' +
      'action (ALLOW/REDACT/BLOCK), the hit list, and the redacted body ' +
      'when the action is REDACT. Hits are logged to dlp_hits without ' +
      'storing the matched text.',
  })
  scan(@Param('tenantId') tenantId: string, @Body() dto: ScanDto) {
    return this.dlp.scan({ tenantId, ...dto });
  }

  @Get('hits')
  recentHits(@Param('tenantId') tenantId: string, @Query('limit') limit?: string) {
    return this.dlp.recentHits({ tenantId, limit: limit ? Number(limit) : undefined });
  }
}
