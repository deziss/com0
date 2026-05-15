import { Module } from '@nestjs/common';
import { BackupDrillsService } from './backup-drills.service.js';
import { BackupDrillsController } from './backup-drills.controller.js';

@Module({
  controllers: [BackupDrillsController],
  providers: [BackupDrillsService],
  exports: [BackupDrillsService],
})
export class BackupDrillsModule {}
