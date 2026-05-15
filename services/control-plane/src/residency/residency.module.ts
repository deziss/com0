import { Module } from '@nestjs/common';
import { ResidencyMigrationService } from './residency.service.js';
import { ResidencyMigrationController } from './residency.controller.js';

@Module({
  controllers: [ResidencyMigrationController],
  providers: [ResidencyMigrationService],
  exports: [ResidencyMigrationService],
})
export class ResidencyModule {}
