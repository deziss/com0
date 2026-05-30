import {
  Body,
  Controller,
  Delete,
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
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  Min,
} from 'class-validator';
import type { Request } from 'express';
import {
  BrandSafetyService,
  type RuleMatcher,
  type SafetyAction,
} from './brand-safety.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreatePolicyDto {
  @IsString() name!: string;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsIn(['ALLOW', 'WARN', 'BLOCK']) defaultAction?: SafetyAction;
  @IsOptional() @IsObject() categoryActions?: Record<string, SafetyAction>;
}

class UpdateActionsDto {
  @IsObject() categoryActions!: Record<string, SafetyAction>;
}

class AddRuleDto {
  @IsString() category!: string;
  @IsIn(['KEYWORD', 'REGEX']) matcher!: RuleMatcher;
  @IsString() pattern!: string;
  @IsOptional() @IsString() language?: string;
  @IsOptional() @IsInt() @Min(1) @Max(5) severity?: number;
}

class EvaluateDto {
  @IsString() text!: string;
  @IsOptional() @IsString() language?: string;
  @IsOptional() @IsUUID() policyId?: string;
  @IsOptional() @IsUUID() messageId?: string;
  @IsOptional() @IsUUID() templateId?: string;
}

@ApiTags('brand-safety')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/brand-safety')
export class BrandSafetyController {
  constructor(private readonly safety: BrandSafetyService) {}

  @Get('policies')
  listPolicies(@Param('tenantId') tenantId: string) {
    return this.safety.listPolicies(tenantId);
  }

  @Post('policies')
  @Audit('brand_safety.policy.create', { resourceType: 'BrandSafetyPolicy' })
  createPolicy(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Body() dto: CreatePolicyDto,
  ) {
    const user = req.user as { id: string };
    return this.safety.createPolicy({ tenantId, ...dto, createdBy: user.id });
  }

  @Post('policies/:id/actions')
  @Audit('brand_safety.policy.actions', { resourceType: 'BrandSafetyPolicy' })
  updateActions(
    @Param('tenantId') tenantId: string,
    @Param('id') policyId: string,
    @Body() dto: UpdateActionsDto,
  ) {
    return this.safety.updateCategoryActions({
      tenantId,
      policyId,
      categoryActions: dto.categoryActions,
    });
  }

  @Get('rules')
  listRules(@Param('tenantId') tenantId: string) {
    return this.safety.listRules(tenantId);
  }

  @Post('rules')
  @Audit('brand_safety.rule.create', { resourceType: 'BrandSafetyRule' })
  addRule(@Param('tenantId') tenantId: string, @Body() dto: AddRuleDto) {
    return this.safety.addRule({ tenantId, ...dto });
  }

  @Delete('rules/:id')
  @Audit('brand_safety.rule.delete', { resourceType: 'BrandSafetyRule' })
  removeRule(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.safety.deleteRule({ tenantId, ruleId: id });
  }

  @Post('evaluate')
  @ApiOperation({
    summary:
      'Evaluate outbound text against the tenant\'s brand-safety policy + ' +
      'the built-in catalog. Returns ALLOW/WARN/BLOCK + the list of matched ' +
      'rules. BLOCK > WARN > ALLOW resolution.',
  })
  evaluate(@Param('tenantId') tenantId: string, @Body() dto: EvaluateDto) {
    return this.safety.evaluate({ tenantId, ...dto });
  }

  @Get('decisions')
  decisions(@Param('tenantId') tenantId: string, @Query('limit') limit?: string) {
    return this.safety.recentDecisions({
      tenantId,
      limit: limit ? Number(limit) : undefined,
    });
  }
}
