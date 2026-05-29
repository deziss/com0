import { Module } from '@nestjs/common';
import { ApiKeyRotationService } from './api-key-rotation.service.js';
import {
  ApiKeyRotationController,
  ApiKeyRotationAdminController,
} from './api-key-rotation.controller.js';

@Module({
  controllers: [ApiKeyRotationController, ApiKeyRotationAdminController],
  providers: [ApiKeyRotationService],
  exports: [ApiKeyRotationService],
})
export class ApiKeyRotationModule {}
