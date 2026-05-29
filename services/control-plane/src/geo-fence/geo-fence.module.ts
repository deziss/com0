import { Module } from '@nestjs/common';
import { GeoFenceService } from './geo-fence.service.js';
import { GeoFenceController, GeoFenceAdminController } from './geo-fence.controller.js';

@Module({
  controllers: [GeoFenceController, GeoFenceAdminController],
  providers: [GeoFenceService],
  exports: [GeoFenceService],
})
export class GeoFenceModule {}
