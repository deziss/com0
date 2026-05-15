import { Module } from '@nestjs/common';
import { NumberPortingService } from './number-porting.service.js';
import { NumberPortingController } from './number-porting.controller.js';

@Module({
  controllers: [NumberPortingController],
  providers: [NumberPortingService],
  exports: [NumberPortingService],
})
export class NumberPortingModule {}
