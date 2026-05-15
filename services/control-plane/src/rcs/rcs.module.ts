import { Module } from '@nestjs/common';
import { RcsService } from './rcs.service.js';
import { RcsController, RcsAdminController, RcsInternalController } from './rcs.controller.js';

@Module({
  controllers: [RcsController, RcsAdminController, RcsInternalController],
  providers: [RcsService],
  exports: [RcsService],
})
export class RcsModule {}
