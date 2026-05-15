import { Body, Controller, Param, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsOptional, IsString, IsUUID, Matches, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import { TemplateTranslationService } from './translation.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class GlossaryEntryDto {
  @IsString() source!: string;
  @IsString() translation!: string;
}

class TranslateDto {
  @IsUUID() sourceVersionId!: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(20) @IsString({ each: true })
  @Matches(/^[a-z]{2}(-[A-Z]{2})?$/, { each: true, message: 'targetLocales must be BCP-47 (e.g. es-ES)' })
  targetLocales!: string[];
  @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => GlossaryEntryDto)
  glossaryTerms?: GlossaryEntryDto[];
  @IsOptional() @IsBoolean() preserveVariables?: boolean;
}

@ApiTags('templates')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/templates/:templateId/translate')
export class TemplateTranslationController {
  constructor(private readonly translation: TemplateTranslationService) {}

  @Post()
  @Audit('template.translate', { resourceType: 'MessageTemplate' })
  @ApiOperation({
    summary:
      'Translate a template version into one or more locales. Drafts land as new versions on ' +
      'the same template (status=DRAFT) so the operator can review before publishing. Variables ' +
      'are preserved verbatim — the LLM is instructed not to touch them, and we re-validate.',
  })
  translate(
    @Param('tenantId') tenantId: string,
    @Param('templateId') templateId: string,
    @Body() dto: TranslateDto,
  ) {
    return this.translation.translate({ tenantId, templateId, ...dto });
  }
}
