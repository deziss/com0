import { Module } from '@nestjs/common';
import { ConversionFunnelsService } from './conversion-funnels.service.js';
import { ConversionFunnelsController } from './conversion-funnels.controller.js';

@Module({
  controllers: [ConversionFunnelsController],
  providers: [ConversionFunnelsService],
  exports: [ConversionFunnelsService],
})
export class ConversionFunnelsModule {}
