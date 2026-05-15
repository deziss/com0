import { Module } from '@nestjs/common';
import { ApiKeyActivityService } from './activity.service.js';
import { ApiKeyActivityController } from './activity.controller.js';

@Module({
  controllers: [ApiKeyActivityController],
  providers: [ApiKeyActivityService],
  exports: [ApiKeyActivityService],
})
export class ApiKeysModule {}
