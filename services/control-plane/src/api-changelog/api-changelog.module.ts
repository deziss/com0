import { Module } from '@nestjs/common';
import { ApiChangelogService } from './api-changelog.service.js';
import {
  ApiChangelogPublicController,
  ApiChangelogAdminController,
} from './api-changelog.controller.js';

@Module({
  controllers: [ApiChangelogPublicController, ApiChangelogAdminController],
  providers: [ApiChangelogService],
  exports: [ApiChangelogService],
})
export class ApiChangelogModule {}
