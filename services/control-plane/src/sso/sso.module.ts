import { Module } from '@nestjs/common';
import { SsoService } from './sso.service.js';
import { SsoController } from './sso.controller.js';

@Module({
  controllers: [SsoController],
  providers: [SsoService],
  exports: [SsoService],
})
export class SsoModule {}
