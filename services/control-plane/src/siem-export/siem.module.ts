import { Module } from '@nestjs/common';
import { SiemService } from './siem.service.js';
import { SiemController } from './siem.controller.js';

@Module({
  controllers: [SiemController],
  providers: [SiemService],
  exports: [SiemService],
})
export class SiemExportModule {}
