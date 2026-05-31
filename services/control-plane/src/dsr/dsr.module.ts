import { Module } from '@nestjs/common';
import { DsrService } from './dsr.service.js';
import { DsrController } from './dsr.controller.js';
import { ConsentModule } from '../consent/consent.module.js';

@Module({
  imports: [ConsentModule],
  controllers: [DsrController],
  providers: [DsrService],
  exports: [DsrService],
})
export class DsrModule {}
