import { Module } from '@nestjs/common';
import { TwoFactorService } from './two-factor.service.js';
import { TwoFactorController } from './two-factor.controller.js';

@Module({
  controllers: [TwoFactorController],
  providers: [TwoFactorService],
  exports: [TwoFactorService],
})
export class TwoFactorModule {}
