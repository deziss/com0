import { Module } from '@nestjs/common';
import { DsrService } from './dsr.service.js';
import { DsrController } from './dsr.controller.js';

@Module({
  controllers: [DsrController],
  providers: [DsrService],
  exports: [DsrService],
})
export class DsrModule {}
