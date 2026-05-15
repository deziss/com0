import { Module } from '@nestjs/common';
import { NumbersService } from './numbers.service.js';
import { NumbersController } from './numbers.controller.js';

@Module({
  controllers: [NumbersController],
  providers: [NumbersService],
  exports: [NumbersService],
})
export class NumbersModule {}
