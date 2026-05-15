import {
  Body,
  Controller,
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
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
  Matches,
} from 'class-validator';
import type { Request } from 'express';
import {
  NumberPortingService,
  type PortDirection,
  type PortStatus,
} from './number-porting.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreatePortDto {
  @IsIn(['PORT_IN', 'PORT_OUT']) direction!: PortDirection;
  @Matches(/^\+[1-9]\d{6,14}$/, { message: 'phoneNumber must be E.164' }) phoneNumber!: string;
  @IsOptional() @IsString() projectId?: string;
  @IsOptional() @IsString() senderId?: string;
  @IsOptional() @IsString() otherCarrier?: string;
  @IsOptional() @IsString() otherAccountNumber?: string;
  @IsOptional() @IsString() otherPin?: string;
  @IsOptional() @IsObject() serviceAddress?: Record<string, unknown>;
  @IsString() @MaxLength(200) authorizedName!: string;
  @IsOptional() @IsString() @MaxLength(200) authorizedEmail?: string;
  @IsOptional() @IsString() @MaxLength(40) authorizedPhone?: string;
  @IsOptional() @IsString() notes?: string;
}

class SetDocumentsDto {
  @IsOptional() @IsString() loaDocumentKey?: string;
  @IsOptional() @IsString() billDocumentKey?: string;
}

class SetStatusDto {
  @IsIn([
    'SUBMITTED', 'PENDING_DOCS', 'FOC_GRANTED', 'COMPLETED',
    'REJECTED', 'CANCELED', 'EXCEPTION',
  ]) to!: PortStatus;
  @IsOptional() @IsString() upstreamTicketId?: string;
  @IsOptional() @IsString() focAt?: string;
  @IsOptional() @IsString() rejectionReason?: string;
  @IsOptional() @IsString() message?: string;
}

class CancelDto {
  @IsOptional() @IsString() reason?: string;
}

@ApiTags('number-porting')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/port-requests')
export class NumberPortingController {
  constructor(private readonly porting: NumberPortingService) {}

  @Get()
  list(
    @Param('tenantId') tenantId: string,
    @Query('status') status?: PortStatus,
    @Query('direction') direction?: PortDirection,
  ) {
    return this.porting.list(tenantId, { status, direction });
  }

  @Get(':id')
  get(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.porting.get(tenantId, id);
  }

  @Post()
  @Audit('port_request.create', { resourceType: 'NumberPortRequest' })
  create(@Param('tenantId') tenantId: string, @Body() dto: CreatePortDto) {
    return this.porting.create(tenantId, dto);
  }

  @Post(':id/documents')
  @Audit('port_request.set_documents', { resourceType: 'NumberPortRequest' })
  @ApiOperation({ summary: 'Attach LOA / recent-bill document keys.' })
  setDocuments(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: SetDocumentsDto,
  ) {
    return this.porting.setDocuments(tenantId, id, dto);
  }

  @Post(':id/submit')
  @Audit('port_request.submit', { resourceType: 'NumberPortRequest' })
  @ApiOperation({ summary: 'Submit a DRAFT port to the upstream carrier.' })
  submit(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Req() req: Request,
  ) {
    return this.porting.submit(tenantId, id, (req.user as any)?.id);
  }

  @Post(':id/status')
  @Audit('port_request.set_status', { resourceType: 'NumberPortRequest' })
  @ApiOperation({
    summary:
      'Advance port status. Most often called by upstream-webhook receiver ' +
      'translating provider updates to our state machine. Manually triggerable ' +
      'by porting agents from the admin console.',
  })
  setStatus(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: SetStatusDto,
    @Req() req: Request,
  ) {
    return this.porting.setStatus(tenantId, id, dto.to, {
      ...dto,
      actorId: (req.user as any)?.id,
      actorKind: 'tenant_member',
    });
  }

  @Post(':id/cancel')
  @Audit('port_request.cancel', { resourceType: 'NumberPortRequest' })
  cancel(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: CancelDto,
    @Req() req: Request,
  ) {
    return this.porting.cancel(tenantId, id, (req.user as any)?.id, dto.reason);
  }

  @Get(':id/events')
  listEvents(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.porting.listEvents(tenantId, id);
  }
}
