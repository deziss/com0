import { Module } from '@nestjs/common';
import { ConsentService } from './consent.service.js';
import {
  ConsentDefinitionController,
  ConsentRecordController,
  ConsentInternalController,
} from './consent.controller.js';

@Module({
  controllers: [ConsentDefinitionController, ConsentRecordController, ConsentInternalController],
  providers: [ConsentService],
  exports: [ConsentService],
})
export class ConsentModule {}
