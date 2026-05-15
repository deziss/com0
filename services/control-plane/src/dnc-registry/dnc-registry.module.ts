import { Module } from '@nestjs/common';
import { DncRegistryService } from './dnc-registry.service.js';
import {
  DncRegistryAdminController,
  DncRegistryTenantController,
  DncRegistryInternalController,
} from './dnc-registry.controller.js';

@Module({
  controllers: [
    DncRegistryAdminController,
    DncRegistryTenantController,
    DncRegistryInternalController,
  ],
  providers: [DncRegistryService],
  exports: [DncRegistryService],
})
export class DncRegistryModule {}
