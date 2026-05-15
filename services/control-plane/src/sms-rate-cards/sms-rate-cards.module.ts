import { Module } from '@nestjs/common';
import { SmsRateCardsService } from './sms-rate-cards.service.js';
import {
  SmsRateCardsAdminController,
  SmsRoutingTenantController,
} from './sms-rate-cards.controller.js';

@Module({
  controllers: [SmsRateCardsAdminController, SmsRoutingTenantController],
  providers: [SmsRateCardsService],
  exports: [SmsRateCardsService],
})
export class SmsRateCardsModule {}
