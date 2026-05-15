import { Module } from '@nestjs/common';
import { LinkPoliciesService } from './link-policies.service.js';
import { LinkPoliciesController } from './link-policies.controller.js';

@Module({
  controllers: [LinkPoliciesController],
  providers: [LinkPoliciesService],
  exports: [LinkPoliciesService],
})
export class LinkPoliciesModule {}
