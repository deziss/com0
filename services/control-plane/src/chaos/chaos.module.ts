import { Module } from '@nestjs/common';
import { ChaosService } from './chaos.service.js';
import { ChaosController } from './chaos.controller.js';

@Module({
  controllers: [ChaosController],
  providers: [ChaosService],
  exports: [ChaosService],
})
export class ChaosModule {}
