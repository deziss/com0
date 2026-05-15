import { Module } from '@nestjs/common';
import { PromptLibraryService } from './prompt-library.service.js';
import { PromptLibraryController } from './prompt-library.controller.js';

@Module({
  controllers: [PromptLibraryController],
  providers: [PromptLibraryService],
  exports: [PromptLibraryService],
})
export class PromptLibraryModule {}
