import { Module } from '@nestjs/common';
import { TrustPortalService } from './trust-portal.service.js';
import { TrustPortalController } from './trust-portal.controller.js';

@Module({
  controllers: [TrustPortalController],
  providers: [TrustPortalService],
  exports: [TrustPortalService],
})
export class TrustPortalModule {}
