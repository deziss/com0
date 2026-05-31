import { Module } from '@nestjs/common';
import { SenderIdentitiesService } from './sender-identities.service.js';
import { SenderIdentitiesController, SenderIdentitiesInternalController } from './sender-identities.controller.js';
import { ResourceVersioningModule } from '../resource-versioning/snapshots.module.js';

@Module({
  imports: [ResourceVersioningModule],
  controllers: [SenderIdentitiesController, SenderIdentitiesInternalController],
  providers: [SenderIdentitiesService],
  exports: [SenderIdentitiesService],
})
export class SenderIdentitiesModule {}
