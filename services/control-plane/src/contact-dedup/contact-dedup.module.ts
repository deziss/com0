import { Module } from '@nestjs/common';
import { ContactDedupService } from './contact-dedup.service.js';
import { ContactDedupController } from './contact-dedup.controller.js';

@Module({
  controllers: [ContactDedupController],
  providers: [ContactDedupService],
  exports: [ContactDedupService],
})
export class ContactDedupModule {}
