import { Module } from '@nestjs/common';
import { ScimService } from './scim.service.js';
import { ScimController } from './scim.controller.js';

@Module({
  controllers: [ScimController],
  providers: [ScimService],
  exports: [ScimService],
})
export class ScimModule {}
