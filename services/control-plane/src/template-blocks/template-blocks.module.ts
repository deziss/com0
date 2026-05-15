import { Module } from '@nestjs/common';
import { TemplateBlocksService } from './template-blocks.service.js';
import { TemplateBlocksController } from './template-blocks.controller.js';

@Module({
  controllers: [TemplateBlocksController],
  providers: [TemplateBlocksService],
  exports: [TemplateBlocksService],
})
export class TemplateBlocksModule {}
