import { Module } from '@nestjs/common';
import { DeployHooksService } from './deploy-hooks.service.js';
import {
  DeployHooksController,
  DeployHooksReceiverController,
} from './deploy-hooks.controller.js';

@Module({
  controllers: [DeployHooksController, DeployHooksReceiverController],
  providers: [DeployHooksService],
  exports: [DeployHooksService],
})
export class DeployHooksModule {}
