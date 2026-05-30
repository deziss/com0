import { Module } from '@nestjs/common';
import { BrowserExtensionService } from './browser-extension.service.js';
import {
  BrowserExtensionController,
  BrowserExtensionPublicController,
} from './browser-extension.controller.js';

@Module({
  controllers: [BrowserExtensionController, BrowserExtensionPublicController],
  providers: [BrowserExtensionService],
  exports: [BrowserExtensionService],
})
export class BrowserExtensionModule {}
