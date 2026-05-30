import { Module } from '@nestjs/common';
import { FeatureFlagsService } from './feature-flags.service.js';
import {
  FeatureFlagsAdminController,
  FeatureFlagsTenantController,
} from './feature-flags.controller.js';

@Module({
  controllers: [FeatureFlagsAdminController, FeatureFlagsTenantController],
  providers: [FeatureFlagsService],
  exports: [FeatureFlagsService],
})
export class FeatureFlagsModule {}
