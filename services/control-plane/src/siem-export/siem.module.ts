import { Module } from '@nestjs/common';
import { SiemService } from './siem.service.js';
import { SiemController } from './siem.controller.js';
import { SiemForwarderWorker } from './siem-forwarder.worker.js';

@Module({
  controllers: [SiemController],
  providers: [SiemService, SiemForwarderWorker],
  exports: [SiemService],
})
export class SiemExportModule {}
