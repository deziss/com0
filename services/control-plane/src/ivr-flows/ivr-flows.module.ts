import { Module } from '@nestjs/common';
import { IvrFlowsService } from './ivr-flows.service.js';
import { IvrFlowsController } from './ivr-flows.controller.js';
import { IvrRuntimeService } from './ivr-runtime.service.js';
import { VoiceTwimlController } from './voice-twiml.controller.js';

@Module({
  controllers: [IvrFlowsController, VoiceTwimlController],
  providers: [IvrFlowsService, IvrRuntimeService],
  exports: [IvrFlowsService, IvrRuntimeService],
})
export class IvrFlowsModule {}
