import { Module } from '@nestjs/common';
import { StirShakenService } from './stir-shaken.service.js';
import { StirShakenController, StirShakenInternalController } from './stir-shaken.controller.js';

@Module({
  controllers: [StirShakenController, StirShakenInternalController],
  providers: [StirShakenService],
  exports: [StirShakenService],
})
export class StirShakenModule {}
