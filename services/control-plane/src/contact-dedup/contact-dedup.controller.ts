import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  IsArray,
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  Min,
} from 'class-validator';
import {
  ContactDedupService,
  type MergeCondition,
  type CandidateStatus,
} from './contact-dedup.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreateRuleDto {
  @IsArray()
  @IsIn(['EMAIL_EXACT','PHONE_EXACT','NAME_FUZZY','SOCIAL_ID'], { each: true })
  conditions!: MergeCondition[];
  @IsOptional() @IsNumber() @Min(0) @Max(1) autoMergeThreshold?: number;
  @IsOptional() @IsNumber() @Min(0) @Max(1) minScore?: number;
}

class SetEnabledDto {
  enabled!: boolean;
}

class MergeDto {
  @IsUUID() canonicalId!: string;
  @IsUUID() absorbedId!: string;
  @IsOptional() @IsUUID() candidateId?: string;
}

class UnmergeDto {
  @IsUUID() historyId!: string;
}

@ApiTags('contact-dedup')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/contact-dedup')
export class ContactDedupController {
  constructor(private readonly svc: ContactDedupService) {}

  // ---------- Rules --------------------------------------------------------

  @Get('rules')
  listRules(@Param('tenantId') tenantId: string) {
    return this.svc.listRules(tenantId);
  }

  @Post('rules')
  @Audit('contact_dedup.rule.create', { resourceType: 'ContactMergeRule' })
  createRule(@Param('tenantId') tenantId: string, @Body() dto: CreateRuleDto) {
    return this.svc.createRule({ tenantId, ...dto });
  }

  @Post('rules/:id/enabled')
  @HttpCode(200)
  @Audit('contact_dedup.rule.set_enabled', { resourceType: 'ContactMergeRule' })
  setEnabled(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: SetEnabledDto,
  ) {
    return this.svc.setRuleEnabled(id, tenantId, dto.enabled);
  }

  @Delete('rules/:id')
  @HttpCode(204)
  @Audit('contact_dedup.rule.delete', { resourceType: 'ContactMergeRule' })
  async deleteRule(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    await this.svc.deleteRule(id, tenantId);
  }

  // ---------- Candidates ---------------------------------------------------

  @Get('candidates')
  listCandidates(
    @Param('tenantId') tenantId: string,
    @Query('status') status?: CandidateStatus,
    @Query('limit') limit?: string,
  ) {
    return this.svc.listCandidates(tenantId, status, limit ? parseInt(limit, 10) : 50);
  }

  @Post('candidates/:id/dismiss')
  @HttpCode(200)
  @Audit('contact_dedup.candidate.dismiss', { resourceType: 'ContactMergeCandidate' })
  dismiss(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Query('reviewedBy') reviewedBy: string,
  ) {
    return this.svc.dismissCandidate(id, tenantId, reviewedBy);
  }

  // ---------- Merge / unmerge ----------------------------------------------

  @Post('merge')
  @Audit('contact_dedup.merge', { resourceType: 'Contact' })
  @ApiOperation({ summary: 'Merge absorbed contact into canonical. Reparents messages. Reversible.' })
  merge(
    @Param('tenantId') tenantId: string,
    @Body() dto: MergeDto,
  ) {
    return this.svc.merge({
      tenantId,
      canonicalId: dto.canonicalId,
      absorbedId: dto.absorbedId,
      candidateId: dto.candidateId,
      actorKind: 'tenant_member',
    });
  }

  @Post('unmerge')
  @HttpCode(200)
  @Audit('contact_dedup.unmerge', { resourceType: 'Contact' })
  @ApiOperation({ summary: 'Reverse a previous merge. Restores the absorbed contact and reparents messages.' })
  unmerge(
    @Param('tenantId') tenantId: string,
    @Body() dto: UnmergeDto,
    @Query('by') by: string,
  ) {
    return this.svc.unmerge(dto.historyId, tenantId, by);
  }

  // ---------- History ------------------------------------------------------

  @Get('contacts/:contactId/history')
  history(
    @Param('tenantId') tenantId: string,
    @Param('contactId') contactId: string,
  ) {
    return this.svc.listHistory(tenantId, contactId);
  }

  // ---------- Scan worker --------------------------------------------------

  @Post('scan')
  @HttpCode(200)
  @ApiOperation({ summary: 'Cron-callable: scan contacts for merge candidates.' })
  scan(@Param('tenantId') tenantId: string) {
    return this.svc.runScan(tenantId);
  }
}
