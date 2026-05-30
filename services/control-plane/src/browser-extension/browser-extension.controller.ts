import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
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
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
} from 'class-validator';
import type { Request } from 'express';
import { BrowserExtensionService } from './browser-extension.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class EnrollDto {
  @IsString() browser!: string;
  @IsString() extensionVersion!: string;
  @IsOptional() @IsArray() scopes?: string[];
}

class PairDto {
  @IsString() enrollmentCode!: string;
  @IsOptional() @IsString() deviceHash?: string;
}

class VerifyDto {
  @IsString() sessionToken!: string;
}

class RecordActionDto {
  @IsUUID() installId!: string;
  @IsString() action!: string;
  @IsOptional() @IsString() resourceType?: string;
  @IsOptional() @IsUUID() resourceId?: string;
  @IsOptional() @IsString() host?: string;
  @IsOptional() @IsObject() metadata?: Record<string, unknown>;
}

class RevokeDto {
  @IsString() reason!: string;
}

@ApiTags('browser-extension')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/extension')
export class BrowserExtensionController {
  constructor(private readonly ext: BrowserExtensionService) {}

  @Post('enroll')
  @Audit('extension.enroll', { resourceType: 'BrowserExtensionInstall' })
  @ApiOperation({
    summary:
      'Dashboard endpoint. Returns a one-shot enrollment code the user ' +
      'pastes into the freshly-installed extension. The code expires in ' +
      '10 minutes.',
  })
  enroll(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Body() dto: EnrollDto,
  ) {
    const user = req.user as { id: string };
    return this.ext.enroll({ tenantId, userId: user.id, ...dto });
  }

  @Get('installs')
  list(@Req() req: Request, @Param('tenantId') tenantId: string) {
    const user = req.user as { id: string };
    return this.ext.listForUser({ tenantId, userId: user.id });
  }

  @Delete('installs/:installId')
  @Audit('extension.revoke', { resourceType: 'BrowserExtensionInstall' })
  revoke(
    @Param('tenantId') tenantId: string,
    @Param('installId') installId: string,
    @Body() dto: RevokeDto,
  ) {
    return this.ext.revoke({ installId, tenantId, reason: dto.reason });
  }

  @Get('installs/:installId/actions')
  actions(@Param('installId') installId: string, @Query('limit') limit?: string) {
    return this.ext.listActions({ installId, limit: limit ? Number(limit) : undefined });
  }
}

// Public endpoints — called by the extension itself (no JWT — uses the
// one-shot enrollment code or the long-lived session token).
@ApiTags('browser-extension')
@Controller('extension')
export class BrowserExtensionPublicController {
  constructor(private readonly ext: BrowserExtensionService) {}

  @Post('pair')
  @ApiOperation({
    summary:
      'Exchange a one-shot enrollment code for a 30-day session token. ' +
      'Future extension calls present the token in X-Com0-Extension-Token.',
  })
  pair(@Body() dto: PairDto, @Headers('user-agent') ua?: string) {
    return this.ext.pair({ ...dto, userAgent: ua });
  }

  @Post('verify')
  verify(@Body() dto: VerifyDto) {
    return this.ext.verifyToken({ sessionToken: dto.sessionToken });
  }

  @Post('refresh')
  refresh(@Body() dto: { installId: string }) {
    return this.ext.refresh({ installId: dto.installId });
  }

  @Post('actions')
  recordAction(@Body() dto: RecordActionDto) {
    return this.ext.recordAction(dto);
  }
}
