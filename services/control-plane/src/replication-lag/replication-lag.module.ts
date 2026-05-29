import { Module } from '@nestjs/common';
import { ReplicationLagService } from './replication-lag.service.js';
import {
  ReplicationLagSampleController,
  ReplicationLagAdminController,
} from './replication-lag.controller.js';

@Module({
  controllers: [ReplicationLagSampleController, ReplicationLagAdminController],
  providers: [ReplicationLagService],
  exports: [ReplicationLagService],
})
export class ReplicationLagModule {}
