import { Module } from '@nestjs/common';
import { ProviderErrorCodesService } from './provider-error-codes.service.js';
import {
  ProviderErrorCodesController,
  ProviderErrorCodesInternalController,
} from './provider-error-codes.controller.js';

@Module({
  controllers: [ProviderErrorCodesController, ProviderErrorCodesInternalController],
  providers: [ProviderErrorCodesService],
  exports: [ProviderErrorCodesService],
})
export class ProviderErrorCodesModule {}
