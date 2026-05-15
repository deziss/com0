import { Module } from '@nestjs/common';
import { PushTokensService } from './push-tokens.service.js';
import { PushTokensController, PushTokensInternalController } from './push-tokens.controller.js';

@Module({
  controllers: [PushTokensController, PushTokensInternalController],
  providers: [PushTokensService],
  exports: [PushTokensService],
})
export class PushTokensModule {}
