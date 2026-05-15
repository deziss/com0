import { Module } from '@nestjs/common';
import { IvrFlowsService } from './ivr-flows.service.js';
import { IvrFlowsController } from './ivr-flows.controller.js';

@Module({
  controllers: [IvrFlowsController],
  providers: [IvrFlowsService],
  exports: [IvrFlowsService],
})
export class IvrFlowsModule {}
