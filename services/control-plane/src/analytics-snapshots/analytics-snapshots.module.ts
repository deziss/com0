import { Module } from '@nestjs/common';
import { AnalyticsSnapshotsWorker } from './analytics-snapshots.worker.js';
import { AnalyticsModule } from '../analytics/analytics.module.js';

@Module({
  imports: [AnalyticsModule],
  providers: [AnalyticsSnapshotsWorker],
})
export class AnalyticsSnapshotsModule {}
