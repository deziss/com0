import { Module } from '@nestjs/common';
import { BrandSafetyService } from './brand-safety.service.js';
import { BrandSafetyController } from './brand-safety.controller.js';

@Module({
  controllers: [BrandSafetyController],
  providers: [BrandSafetyService],
  exports: [BrandSafetyService],
})
export class BrandSafetyModule {}
