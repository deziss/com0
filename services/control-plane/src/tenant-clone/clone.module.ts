import { Module } from '@nestjs/common';
import { TenantCloneService } from './clone.service.js';
import { TenantCloneController } from './clone.controller.js';

@Module({
  controllers: [TenantCloneController],
  providers: [TenantCloneService],
  exports: [TenantCloneService],
})
export class TenantCloneModule {}
