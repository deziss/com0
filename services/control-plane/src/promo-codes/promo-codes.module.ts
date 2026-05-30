import { Module } from '@nestjs/common';
import { PromoCodesService } from './promo-codes.service.js';
import {
  PromoCodesAdminController,
  PromoCodesTenantController,
} from './promo-codes.controller.js';

@Module({
  controllers: [PromoCodesAdminController, PromoCodesTenantController],
  providers: [PromoCodesService],
  exports: [PromoCodesService],
})
export class PromoCodesModule {}
