import { Module } from '@nestjs/common';
import { AbuseScannerService } from './abuse-scanner.service.js';
import { AbuseController } from './abuse.controller.js';

@Module({
  controllers: [AbuseController],
  providers: [AbuseScannerService],
  exports: [AbuseScannerService],
})
export class AbuseModule {}
