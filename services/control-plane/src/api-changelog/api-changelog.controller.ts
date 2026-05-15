import {
  Body,
  Controller,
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
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
  Matches,
} from 'class-validator';
import {
  ApiChangelogService,
  type ChangeType,
  type VersionStatus,
} from './api-changelog.service.js';

class CreateVersionDto {
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'version must be YYYY-MM-DD' })
  version!: string;
  @IsOptional() @IsIn(['BETA', 'GA', 'DEPRECATED', 'SUNSET']) status?: VersionStatus;
  @IsOptional() @IsString() releaseNotes?: string;
  @IsOptional() @IsString() gaAt?: string;
  @IsOptional() @IsString() sunsetAt?: string;
}

class PromoteVersionDto {
  @IsIn(['BETA', 'GA', 'DEPRECATED', 'SUNSET']) to!: VersionStatus;
}

class CreateEntryDto {
  @Matches(/^\d{4}-\d{2}-\d{2}$/) version!: string;
  @IsIn(['ADDITIVE', 'BEHAVIORAL', 'BREAKING', 'DEPRECATION', 'SECURITY']) changeType!: ChangeType;
  @IsString() @MaxLength(200) title!: string;
  @IsOptional() @IsString() method?: string;
  @IsOptional() @IsString() path?: string;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsString() migrationGuide?: string;
  @IsOptional() @IsString() removedIn?: string;
  @IsOptional() @IsArray() tags?: string[];
  @IsOptional() @IsBoolean() published?: boolean;
}

// ---------- Public changelog (no auth — anyone can read) -----------------

@ApiTags('api-changelog')
@Controller('changelog')
export class ApiChangelogPublicController {
  constructor(private readonly changelog: ApiChangelogService) {}

  @Get('versions')
  @ApiOperation({ summary: 'List all API versions and their lifecycle status.' })
  listVersions() {
    return this.changelog.listVersions();
  }

  @Get('versions/current')
  currentVersion() {
    return this.changelog.currentVersion();
  }

  @Get()
  @ApiOperation({
    summary:
      'Machine-readable changelog feed. The docs site renders this; clients ' +
      'can poll it to detect upcoming breaking changes. Defaults to published ' +
      'entries only.',
  })
  list(
    @Query('version') version?: string,
    @Query('changeType') changeType?: ChangeType,
    @Query('tag') tag?: string,
  ) {
    return this.changelog.listEntries({ version, changeType, tag, publishedOnly: true });
  }
}

// ---------- Admin management (JWT-guarded) --------------------------------

@ApiTags('api-changelog')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('admin/changelog')
export class ApiChangelogAdminController {
  constructor(private readonly changelog: ApiChangelogService) {}

  @Post('versions')
  createVersion(@Body() dto: CreateVersionDto) {
    return this.changelog.createVersion(dto);
  }

  @Post('versions/:version/promote')
  @HttpCode(204)
  promoteVersion(
    @Param('version') version: string,
    @Body() dto: PromoteVersionDto,
  ) {
    return this.changelog.promoteVersion(version, dto.to);
  }

  @Post('entries')
  createEntry(@Body() dto: CreateEntryDto) {
    return this.changelog.createEntry(dto);
  }

  @Post('entries/:id/publish')
  @HttpCode(204)
  publish(@Param('id') id: string) {
    return this.changelog.publishEntry(id);
  }

  @Post('notify-breaking')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Trigger the breaking-change notification digest. Called by the daily ' +
      'cron; also triggerable manually from the admin console.',
  })
  notifyBreaking() {
    return this.changelog.notifyBreaking();
  }

  @Get('entries')
  listAll(
    @Query('version') version?: string,
    @Query('changeType') changeType?: ChangeType,
    @Query('tag') tag?: string,
  ) {
    return this.changelog.listEntries({ version, changeType, tag, publishedOnly: false });
  }
}
