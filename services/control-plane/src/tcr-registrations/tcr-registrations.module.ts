import { Module } from '@nestjs/common';
import { TcrRegistrationsService } from './tcr-registrations.service.js';
import { TcrRegistrationsController } from './tcr-registrations.controller.js';

@Module({
  controllers: [TcrRegistrationsController],
  providers: [TcrRegistrationsService],
  exports: [TcrRegistrationsService],
})
export class TcrRegistrationsModule {}
