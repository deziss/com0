import { Controller, Get, Param, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { ProviderHealthService } from './provider-health.service.js';

@ApiTags('provider-health')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/provider-health')
export class ProviderHealthController {
  constructor(private readonly health: ProviderHealthService) {}

  @Get()
  @ApiOperation({
    summary:
      'Per-provider rate-limit + circuit-breaker state. Aggregates Prometheus metrics across ' +
      'all dispatcher pods. Cached 10 s.',
  })
  list(@Param('tenantId') tenantId: string, @Param('projectId') projectId: string) {
    return this.health.list(tenantId, projectId);
  }
}
