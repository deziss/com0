import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  IsArray,
  IsIn,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import type { Request } from 'express';
import { CsvMapperService, type TargetType } from './csv-mapper.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreateMappingDto {
  @IsString() @MaxLength(120) name!: string;
  @IsIn(['CONTACT', 'MESSAGE']) targetType!: TargetType;
  @IsObject() columnMap!: Record<string, string>;
  @IsArray() sourceHeaders!: string[];
  @IsOptional() @IsString() projectId?: string;
}

class UpdateMappingDto {
  @IsOptional() @IsString() @MaxLength(120) name?: string;
  @IsOptional() @IsObject() columnMap?: Record<string, string>;
}

class PreviewDto {
  @IsObject() columnMap!: Record<string, string>;
  @IsIn(['CONTACT', 'MESSAGE']) targetType!: TargetType;
  @IsArray() rows!: Record<string, string>[];
}

class SuggestDto {
  @IsArray() headers!: string[];
  @IsIn(['CONTACT', 'MESSAGE']) targetType!: TargetType;
}

@ApiTags('csv-mapper')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/csv-mappings')
export class CsvMapperController {
  constructor(private readonly mapper: CsvMapperService) {}

  @Get()
  @ApiOperation({
    summary:
      'List saved column-mapping templates. Ordered by most-recently-used first ' +
      'so the bulk-upload wizard can pre-select the likeliest fit.',
  })
  list(
    @Param('tenantId') tenantId: string,
    @Query('projectId') projectId?: string,
    @Query('targetType') targetType?: TargetType,
  ) {
    return this.mapper.list({ tenantId, projectId, targetType });
  }

  @Get(':id')
  get(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.mapper.get({ tenantId, id });
  }

  @Post()
  @Audit('csv_mapping.create', { resourceType: 'CsvMapping' })
  create(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Body() dto: CreateMappingDto,
  ) {
    const user = req.user as { id: string };
    return this.mapper.create({ ...dto, tenantId, createdBy: user.id });
  }

  @Patch(':id')
  @Audit('csv_mapping.update', { resourceType: 'CsvMapping' })
  update(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: UpdateMappingDto,
  ) {
    return this.mapper.update({ tenantId, id, ...dto });
  }

  @Delete(':id')
  @Audit('csv_mapping.delete', { resourceType: 'CsvMapping' })
  delete(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.mapper.delete({ tenantId, id });
  }

  @Post('suggest')
  @ApiOperation({
    summary:
      'Given a CSV\'s header row, suggest the best saved template + ' +
      'auto-infer any unmapped columns. Called before the user picks a ' +
      'mapping in the upload wizard.',
  })
  suggest(@Param('tenantId') tenantId: string, @Body() dto: SuggestDto) {
    return this.mapper.suggest({ tenantId, ...dto });
  }

  @Post('preview')
  @ApiOperation({
    summary:
      'Apply a column map to the first 20 rows of a CSV and return the ' +
      'transformed result. Shows operators exactly what the import will ' +
      'produce before they commit the full file.',
  })
  preview(@Param('tenantId') tenantId: string, @Body() dto: PreviewDto) {
    return this.mapper.preview({ tenantId, ...dto });
  }
}
