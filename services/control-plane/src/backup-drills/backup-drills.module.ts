import { Module } from '@nestjs/common';
import { BackupDrillsService } from './backup-drills.service.js';
import { BackupDrillsController } from './backup-drills.controller.js';
import { BackupDrillsWorker } from './backup-drills.worker.js';

@Module({
  controllers: [BackupDrillsController],
  providers: [BackupDrillsService, BackupDrillsWorker],
  exports: [BackupDrillsService],
})
export class BackupDrillsModule {}
