import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { IsBoolean, IsIn, IsOptional, IsString } from 'class-validator';
import type { Request } from 'express';
import {
  HolidayCalendarService,
  type HolidayKind,
} from './holiday-calendar.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class AddEntryDto {
  @IsString() name!: string;
  @IsString() observedOn!: string;
  @IsOptional() @IsIn(['PUBLIC', 'COMPANY', 'OBSERVED']) kind?: HolidayKind;
  @IsOptional() @IsBoolean() halfDay?: boolean;
  @IsOptional() @IsString() notes?: string;
}

class SubscribeDto {
  @IsString() countryCode!: string;
}

@ApiTags('holiday-calendar')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/holidays')
export class HolidayCalendarController {
  constructor(private readonly cal: HolidayCalendarService) {}

  @Get()
  list(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Query('from') fromDate?: string,
    @Query('to') toDate?: string,
  ) {
    return this.cal.list({ tenantId, projectId, fromDate, toDate });
  }

  @Post()
  @Audit('holiday.entry.add', { resourceType: 'HolidayEntry' })
  add(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: AddEntryDto,
  ) {
    const user = req.user as { id: string };
    return this.cal.addEntry({ tenantId, projectId, ...dto, createdBy: user.id });
  }

  @Delete(':id')
  @Audit('holiday.entry.delete', { resourceType: 'HolidayEntry' })
  remove(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.cal.deleteEntry({ tenantId, entryId: id });
  }

  @Get('subscriptions')
  listSubscriptions(@Param('projectId') projectId: string) {
    return this.cal.listSubscriptions(projectId);
  }

  @Post('subscriptions')
  @Audit('holiday.subscription.add', { resourceType: 'HolidayCalendar' })
  @ApiOperation({
    summary:
      'Subscribe the project to a country\'s PUBLIC holidays. Hand-entered ' +
      'rows are preserved (we INSERT ON CONFLICT DO NOTHING), so a project ' +
      'can override the catalog locally.',
  })
  subscribe(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: SubscribeDto,
  ) {
    return this.cal.subscribeToCountry({ tenantId, projectId, countryCode: dto.countryCode });
  }

  @Delete('subscriptions/:countryCode')
  @Audit('holiday.subscription.remove', { resourceType: 'HolidayCalendar' })
  unsubscribe(
    @Param('projectId') projectId: string,
    @Param('countryCode') countryCode: string,
  ) {
    return this.cal.unsubscribeFromCountry({ projectId, countryCode });
  }

  @Get('check')
  @ApiOperation({
    summary:
      'Hot-path lookup: is `date` (YYYY-MM-DD) a holiday for this project? ' +
      'Read by out-of-office, quiet-hours, SLA, scheduled-reports.',
  })
  check(@Param('projectId') projectId: string, @Query('date') date: string) {
    return this.cal.isHoliday(projectId, date);
  }
}
