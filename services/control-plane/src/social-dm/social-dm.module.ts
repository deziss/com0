import { Module } from '@nestjs/common';
import { SocialDmService } from './social-dm.service.js';
import { SocialDmController, SocialDmInternalController } from './social-dm.controller.js';

@Module({
  controllers: [SocialDmController, SocialDmInternalController],
  providers: [SocialDmService],
  exports: [SocialDmService],
})
export class SocialDmModule {}
