import { Module } from '@nestjs/common';
import { LimitsController } from './limits.controller.js';
import { RateLimitOverridesService } from './overrides.service.js';
import { RateLimitOverridesController } from './overrides.controller.js';

@Module({
  controllers: [LimitsController, RateLimitOverridesController],
  providers: [RateLimitOverridesService],
  exports: [RateLimitOverridesService],
})
export class LimitsModule {}
