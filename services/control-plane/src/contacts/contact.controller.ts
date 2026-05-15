import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsEmail,
  IsIn,
  IsObject,
  IsOptional,
  IsString,
  ValidateNested,
} from 'class-validator';
import { ContactService, type UpsertContactInput } from './contact.service.js';

class ConsentDto {
  @IsOptional() @IsBoolean() email?: boolean;
  @IsOptional() @IsBoolean() sms?: boolean;
  @IsOptional() @IsBoolean() whatsapp?: boolean;
  @IsOptional() @IsBoolean() push?: boolean;
  @IsOptional() @IsBoolean() voice?: boolean;
}

class UpsertContactDto implements UpsertContactInput {
  @IsOptional() @IsString() externalId?: string;
  @IsOptional() @IsEmail() email?: string;
  @IsOptional() @IsString() phoneE164?: string;
  @IsOptional() @IsString() whatsappE164?: string;
  @IsOptional() @IsString() firstName?: string;
  @IsOptional() @IsString() lastName?: string;
  @IsOptional() @IsString() locale?: string;
  @IsOptional() @IsString() timezone?: string;
  @IsOptional() @IsObject() attributes?: Record<string, unknown>;
  @IsOptional() @ValidateNested() @Type(() => ConsentDto) consent?: ConsentDto;
}

class SuppressDto {
  @IsIn(['EMAIL', 'SMS', 'WHATSAPP', 'PUSH', 'VOICE'])
  channel!: 'EMAIL' | 'SMS' | 'WHATSAPP' | 'PUSH' | 'VOICE';
  @IsString() identifier!: string;
  @IsString() reason!: string;
}

@ApiTags('contacts')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/contacts')
export class ContactController {
  constructor(private readonly contacts: ContactService) {}

  @Post()
  @ApiOperation({ summary: 'Upsert a contact (matches by externalId, then email/phone).' })
  upsert(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: UpsertContactDto,
  ) {
    return this.contacts.upsert(tenantId, projectId, dto);
  }

  @Get()
  list(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
    @Query('q') search?: string,
  ) {
    return this.contacts.list(tenantId, projectId, {
      limit: limit ? Number(limit) : undefined,
      cursor,
      search,
    });
  }

  @Get(':id')
  get(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
  ) {
    return this.contacts.get(tenantId, projectId, id);
  }

  @Patch(':id')
  update(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
    @Body() dto: UpsertContactDto,
  ) {
    return this.contacts.update(tenantId, projectId, id, dto);
  }

  @Delete(':id')
  @HttpCode(204)
  async remove(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
  ) {
    await this.contacts.softDelete(tenantId, projectId, id);
  }

  @Post('suppress')
  @ApiOperation({ summary: 'Add an entry to the project-level suppression list.' })
  suppress(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: SuppressDto,
  ) {
    return this.contacts.suppress(tenantId, projectId, dto.channel, dto.identifier, dto.reason);
  }
}
