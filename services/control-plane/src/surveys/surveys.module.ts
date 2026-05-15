import { Module } from '@nestjs/common';
import { SurveysService } from './surveys.service.js';
import { PublicSurveysController, SurveysController } from './surveys.controller.js';

@Module({
  controllers: [SurveysController, PublicSurveysController],
  providers: [SurveysService],
  exports: [SurveysService],
})
export class SurveysModule {}
