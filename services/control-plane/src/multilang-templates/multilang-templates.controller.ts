import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
} from 'class-validator';
import type { Request } from 'express';
import {
  MultilangTemplatesService,
  type MtProvider,
  type TranslationSource,
} from './multilang-templates.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class UpsertTranslationDto {
  @IsString() locale!: string;
  @IsOptional() @IsString() subject?: string;
  @IsString() body!: string;
  @IsOptional() @IsIn(['HUMAN', 'MACHINE', 'IMPORTED']) source?: TranslationSource;
  @IsOptional() @IsBoolean() reviewed?: boolean;
}

class ResolveDto {
  @IsOptional() @IsString() recipientLocale?: string;
}

class UpdateSettingsDto {
  @IsOptional() @IsString() fallbackLocale?: string;
  @IsOptional() @IsArray() @ArrayMinSize(1) supportedLocales?: string[];
  @IsOptional() @IsIn(['GOOGLE', 'DEEPL', 'OPENAI', 'none']) machineTranslateProvider?: MtProvider;
}

@ApiTags('multilang-templates')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/templates/:templateId/translations')
export class MultilangTemplatesController {
  constructor(private readonly ml: MultilangTemplatesService) {}

  @Get()
  list(
    @Param('tenantId') tenantId: string,
    @Param('templateId') templateId: string,
  ) {
    return this.ml.listTranslations({ tenantId, templateId });
  }

  @Post()
  @Audit('template.translation.upsert', { resourceType: 'TemplateTranslation' })
  upsert(
    @Param('tenantId') tenantId: string,
    @Param('templateId') templateId: string,
    @Body() dto: UpsertTranslationDto,
  ) {
    return this.ml.upsertTranslation({ tenantId, templateId, ...dto });
  }

  @Post(':locale/review')
  @Audit('template.translation.review', { resourceType: 'TemplateTranslation' })
  review(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Param('templateId') templateId: string,
    @Param('locale') locale: string,
  ) {
    const user = req.user as { id: string };
    return this.ml.markReviewed({ tenantId, templateId, locale, reviewedBy: user.id });
  }

  @Post('resolve')
  @ApiOperation({
    summary:
      'Dispatcher hot path: returns the right variant for the recipient locale. ' +
      'Resolution order: exact → language-only → tenant fallback → English.',
  })
  resolve(
    @Param('tenantId') tenantId: string,
    @Param('templateId') templateId: string,
    @Body() dto: ResolveDto,
  ) {
    return this.ml.resolveForLocale({ tenantId, templateId, recipientLocale: dto.recipientLocale });
  }
}

@ApiTags('multilang-templates')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/locale-settings')
export class MultilangSettingsController {
  constructor(private readonly ml: MultilangTemplatesService) {}

  @Get()
  get(@Param('tenantId') tenantId: string) {
    return this.ml.getSettings(tenantId);
  }

  @Post()
  @Audit('locale.settings.update', { resourceType: 'TenantLocaleSettings' })
  update(@Param('tenantId') tenantId: string, @Body() dto: UpdateSettingsDto) {
    return this.ml.updateSettings({ tenantId, ...dto });
  }

  @Get('unreviewed-count')
  unreviewedCount(@Param('tenantId') tenantId: string) {
    return this.ml.unreviewedCount(tenantId);
  }
}
