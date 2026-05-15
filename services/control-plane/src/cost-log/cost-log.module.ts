import { Module } from '@nestjs/common';
import { CostModule } from '../cost/cost.module.js';
import { CostLogService } from './cost-log.service.js';
import { CostLogController } from './cost-log.controller.js';

@Module({
  imports: [CostModule],
  controllers: [CostLogController],
  providers: [CostLogService],
  exports: [CostLogService],
})
export class CostLogModule {}
