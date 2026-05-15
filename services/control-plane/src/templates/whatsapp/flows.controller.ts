// WhatsApp Flows compile endpoint. The dashboard's flow editor calls
// this on save so the Meta-shaped JSON is what we persist + register.

import { Body, Controller, Param, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { ArrayMaxSize, IsArray, IsInt, IsOptional, IsString, Matches, Min, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import { WhatsAppFlowsService, type FlowSpec } from './flows.service.js';

class FlowFieldDto {
  @IsString() name!: string;
  @IsString() type!: 'text' | 'email' | 'phone' | 'number' | 'date' | 'dropdown' | 'checkbox' | 'radio';
  @IsOptional() @IsString() label?: string;
  @IsOptional() required?: boolean;
  @IsOptional() options?: { id: string; label: string }[];
  @IsOptional() @IsString() placeholder?: string;
}

class FlowScreenDto {
  @IsString() @Matches(/^[a-z0-9_]+$/) id!: string;
  @IsString() title!: string;
  @IsOptional() @IsString() body?: string;
  @IsArray() @ArrayMaxSize(8) @ValidateNested({ each: true }) @Type(() => FlowFieldDto)
  fields!: FlowFieldDto[];
  @IsOptional() @IsString() next?: string;
  @IsOptional() submit?: { label: string; endpoint: string };
}

class CompileFlowDto {
  @IsString() @Matches(/^[a-z0-9_]+$/) name!: string;
  @IsInt() @Min(1) version!: number;
  @IsArray() @ArrayMaxSize(25) @ValidateNested({ each: true }) @Type(() => FlowScreenDto)
  screens!: FlowScreenDto[];
  @IsOptional() @IsString() termsUrl?: string;
}

@ApiTags('whatsapp-flows')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/whatsapp-flows')
export class WhatsAppFlowsController {
  constructor(private readonly flows: WhatsAppFlowsService) {}

  @Post('compile')
  @ApiOperation({
    summary:
      'Compile a Com0 flow DSL into Meta-compliant Flow JSON. Validates uniqueness, edge ' +
      'reachability, and field-cap limits before emitting JSON. Returns a preview projection ' +
      'for the visual editor as well.',
  })
  compile(
    @Param('tenantId') _tenantId: string,
    @Param('projectId') _projectId: string,
    @Body() dto: CompileFlowDto,
  ) {
    return this.flows.compile(dto as FlowSpec);
  }
}
