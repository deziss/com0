import { Module } from '@nestjs/common';
import { OutOfOfficeService } from './out-of-office.service.js';
import { OutOfOfficeController } from './out-of-office.controller.js';

@Module({
  controllers: [OutOfOfficeController],
  providers: [OutOfOfficeService],
  exports: [OutOfOfficeService],
})
export class OutOfOfficeModule {}
