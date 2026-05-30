import { Module } from '@nestjs/common';
import { EmailHeatmapService } from './email-heatmap.service.js';
import { EmailHeatmapController } from './email-heatmap.controller.js';

@Module({
  controllers: [EmailHeatmapController],
  providers: [EmailHeatmapService],
  exports: [EmailHeatmapService],
})
export class EmailHeatmapModule {}
