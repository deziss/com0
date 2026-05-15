import { Module } from '@nestjs/common';
import { ContactTagsService } from './contact-tags.service.js';
import { ContactTagsController } from './contact-tags.controller.js';

@Module({
  controllers: [ContactTagsController],
  providers: [ContactTagsService],
  exports: [ContactTagsService],
})
export class ContactTagsModule {}
