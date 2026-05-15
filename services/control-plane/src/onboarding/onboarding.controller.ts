import { Controller, Get, Param, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { OnboardingService } from './onboarding.service.js';

@ApiTags('onboarding')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/onboarding')
export class OnboardingController {
  constructor(private readonly onboarding: OnboardingService) {}

  @Get('checklist')
  @ApiOperation({
    summary:
      'Compute the onboarding checklist by querying the actual platform state — not a stored ' +
      'flag, so it self-heals when steps are completed via API rather than the dashboard.',
  })
  checklist(@Param('tenantId') tenantId: string) {
    return this.onboarding.getChecklist(tenantId);
  }
}
