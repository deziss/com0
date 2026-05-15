// Template variable schema endpoints. Mounted on the existing template
// path so the editor's "Variables" tab pulls from a single resource.

import { Body, Controller, Get, Param, Post, Put, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  Matches,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { TemplateVariablesService, type VarType } from './variables.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class VariableDto {
  @IsString() @Matches(/^[a-zA-Z_][a-zA-Z0-9_.]*$/) name!: string;
  @IsIn(['string', 'number', 'boolean', 'date', 'url', 'email', 'phone']) type!: VarType;
  @IsBoolean() required!: boolean;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsString() example?: string;
  @IsOptional() @IsString() defaultValue?: string;
  @IsOptional() @IsString() format?: string;
  @IsOptional() @IsArray() @IsString({ each: true }) enumValues?: string[];
}

class SaveSchemaDto {
  @IsArray() @ArrayMaxSize(64) @ValidateNested({ each: true }) @Type(() => VariableDto)
  variables!: VariableDto[];
}

@ApiTags('templates')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/templates/:templateId/variables')
export class TemplateVariablesController {
  constructor(private readonly variables: TemplateVariablesService) {}

  @Get()
  @ApiOperation({
    summary:
      'Fetch the variable schema for a template, plus the diff between the schema and the ' +
      'variables actually referenced in the latest version body (`unresolved` + `unused`).',
  })
  get(
    @Param('tenantId') tenantId: string,
    @Param('templateId') templateId: string,
  ) {
    return this.variables.getSchema(tenantId, templateId);
  }

  @Put()
  @Audit('template.variables_save', { resourceType: 'MessageTemplate' })
  @ApiOperation({
    summary:
      'Save the variable schema. Replaces the previous schema in full — partial updates would ' +
      'silently drop variables, which is the wrong default for a contract-shaped resource.',
  })
  save(
    @Param('tenantId') tenantId: string,
    @Param('templateId') templateId: string,
    @Body() dto: SaveSchemaDto,
  ) {
    return this.variables.saveSchema(tenantId, templateId, dto.variables);
  }

  @Post('infer')
  @ApiOperation({
    summary:
      'Walk the latest template version body, extract candidate variables, and return them ' +
      'with inferred type + example. The editor uses this to pre-fill the schema form.',
  })
  infer(
    @Param('tenantId') tenantId: string,
    @Param('templateId') templateId: string,
  ) {
    return this.variables.inferCandidates(tenantId, templateId);
  }
}
