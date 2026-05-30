import { Module } from '@nestjs/common';
import { MultilangTemplatesService } from './multilang-templates.service.js';
import {
  MultilangTemplatesController,
  MultilangSettingsController,
} from './multilang-templates.controller.js';

@Module({
  controllers: [MultilangTemplatesController, MultilangSettingsController],
  providers: [MultilangTemplatesService],
  exports: [MultilangTemplatesService],
})
export class MultilangTemplatesModule {}
