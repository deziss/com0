import { Module } from '@nestjs/common';
import { TenantExportService } from './export.service.js';
import { TenantExportController } from './export.controller.js';

@Module({
  controllers: [TenantExportController],
  providers: [TenantExportService],
  exports: [TenantExportService],
})
export class TenantExportModule {}
