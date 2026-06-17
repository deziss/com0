import { Global, Module } from '@nestjs/common';
import { SecretsService } from './secrets.service.js';
import { SecretsController } from './secrets.controller.js';

@Global()
@Module({
  controllers: [SecretsController],
  providers: [SecretsService],
  exports: [SecretsService],
})
export class SecretsModule {}
