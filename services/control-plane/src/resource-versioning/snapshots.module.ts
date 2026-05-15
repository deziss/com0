import { Module } from '@nestjs/common';
import { SnapshotsService } from './snapshots.service.js';
import { SnapshotsController } from './snapshots.controller.js';

@Module({
  controllers: [SnapshotsController],
  providers: [SnapshotsService],
  exports: [SnapshotsService],
})
export class ResourceVersioningModule {}
