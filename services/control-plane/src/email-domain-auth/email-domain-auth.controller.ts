import {
  Controller, Get, Post, Param, Body, Query,
  UseGuards, HttpCode, HttpStatus,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { IsString } from 'class-validator';
import { EmailDomainAuthService } from './email-domain-auth.service.js';

class AddDomainDto {
  @IsString() domain!: string;
  @IsString() tenantId!: string;
}

@UseGuards(AuthGuard('jwt'))
@Controller('projects/:projectId/email-domains')
export class EmailDomainAuthController {
  constructor(private readonly svc: EmailDomainAuthService) {}

  @Get()
  list(@Param('projectId') projectId: string) {
    return this.svc.listDomains(projectId);
  }

  @Get(':id')
  get(@Param('id') id: string, @Param('projectId') projectId: string) {
    return this.svc.getDomain(id, projectId);
  }

  @Post()
  add(@Param('projectId') projectId: string, @Body() body: AddDomainDto) {
    return this.svc.addDomain(projectId, body.tenantId, body.domain);
  }

  @Post(':id/verify')
  @HttpCode(HttpStatus.OK)
  verify(@Param('id') id: string, @Param('projectId') projectId: string) {
    return this.svc.verifyDomain(id, projectId);
  }

  @Post(':id/rotate-dkim')
  @HttpCode(HttpStatus.OK)
  rotateDkim(@Param('id') id: string, @Param('projectId') projectId: string) {
    return this.svc.rotateDkimKey(id, projectId);
  }
}

@Controller('internal/email-domains')
export class EmailDomainAuthInternalController {
  constructor(private readonly svc: EmailDomainAuthService) {}

  @Post('sweep-verifications')
  @HttpCode(HttpStatus.OK)
  sweep() {
    return this.svc.sweepPendingVerifications();
  }
}
