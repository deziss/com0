import { Body, Controller, Get, HttpCode, Param, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Min,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { BackupDrillsService, type DrillCheckId } from './backup-drills.service.js';

class StartDto {
  @IsString() backupLabel!: string;
  @IsString() restoreTargetAt!: string;
}

class CheckDto {
  @IsIn([
    'row_counts_match',
    'audit_chain_intact',
    'fk_references_valid',
    'extensions_loaded',
    'pitr_target_reached',
  ])
  id!: DrillCheckId;
  @IsBoolean() passed!: boolean;
  @IsOptional() @IsString() detail?: string | null;
}

class RecordDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(40)
  @ValidateNested({ each: true }) @Type(() => CheckDto)
  checks!: CheckDto[];
  @IsInt() @Min(0) bytesRestored!: number;
  @IsInt() @Min(0) durationMs!: number;
}

class AbandonDto {
  @IsString() reason!: string;
}

@ApiTags('backup-drills')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('admin/backup-drills')
export class BackupDrillsController {
  constructor(private readonly drills: BackupDrillsService) {}

  @Get()
  list(@Query('limit') limit?: string) {
    return this.drills.list(limit ? Number(limit) : undefined);
  }

  @Get('latest')
  @ApiOperation({
    summary:
      'Most recent finished drill — backs the compliance vault tile that says "last backup ' +
      'verified at <when>". A failed latest is a P1 incident.',
  })
  latest() {
    return this.drills.latest();
  }

  @Get(':id')
  get(@Param('id') id: string) {
    return this.drills.get(id);
  }

  // The worker pod calls these three; they're under /admin/ but the
  // production deployment puts a separate auth guard in front.
  @Post()
  @HttpCode(201)
  start(@Body() dto: StartDto) {
    return this.drills.start(dto);
  }

  @Post(':id/record')
  @HttpCode(200)
  record(@Param('id') id: string, @Body() dto: RecordDto) {
    return this.drills.record({
      id,
      bytesRestored: dto.bytesRestored,
      durationMs: dto.durationMs,
      checks: dto.checks.map((c) => ({
        id: c.id,
        passed: c.passed,
        detail: c.detail ?? null,
      })),
    });
  }

  @Post(':id/abandon')
  @HttpCode(200)
  abandon(@Param('id') id: string, @Body() dto: AbandonDto) {
    return this.drills.abandon(id, dto.reason);
  }
}
