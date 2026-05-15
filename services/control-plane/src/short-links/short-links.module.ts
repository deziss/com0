import { Module } from '@nestjs/common';
import { ShortLinksService } from './short-links.service.js';
import { ShortLinksController, ShortLinksInternalController } from './short-links.controller.js';

@Module({
  controllers: [ShortLinksController, ShortLinksInternalController],
  providers: [ShortLinksService],
  exports: [ShortLinksService],
})
export class ShortLinksModule {}
