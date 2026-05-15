import { Module } from '@nestjs/common';
import { ContactImportsService } from './contact-imports.service.js';
import { ContactImportsController, ContactImportsInternalController } from './contact-imports.controller.js';

@Module({
  controllers: [ContactImportsController, ContactImportsInternalController],
  providers: [ContactImportsService],
  exports: [ContactImportsService],
})
export class ContactImportsModule {}
