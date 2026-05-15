import { Module } from '@nestjs/common';
import { IndiaDltService } from './india-dlt.service.js';
import { IndiaDltController } from './india-dlt.controller.js';

@Module({
  controllers: [IndiaDltController],
  providers: [IndiaDltService],
  exports: [IndiaDltService],
})
export class IndiaDltModule {}
