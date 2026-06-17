import { Global, Module } from '@nestjs/common';
import { HipaaService } from './hipaa.service.js';

@Global()
@Module({
  providers: [HipaaService],
  exports: [HipaaService],
})
export class HipaaModule {}
