import { Module } from '@nestjs/common';
import { CustomFieldsService } from './custom-fields.service.js';
import { CustomFieldsController } from './custom-fields.controller.js';

@Module({
  controllers: [CustomFieldsController],
  providers: [CustomFieldsService],
  exports: [CustomFieldsService],
})
export class CustomFieldsModule {}
