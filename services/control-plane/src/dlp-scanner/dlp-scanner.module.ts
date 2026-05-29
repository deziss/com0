import { Module } from '@nestjs/common';
import { DlpScannerService } from './dlp-scanner.service.js';
import { DlpScannerController } from './dlp-scanner.controller.js';

@Module({
  controllers: [DlpScannerController],
  providers: [DlpScannerService],
  exports: [DlpScannerService],
})
export class DlpScannerModule {}
