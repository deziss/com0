import { Module } from '@nestjs/common';
import { DnsRecordsService } from './dns-records.service.js';
import { DnsRecordsController } from './dns-records.controller.js';

@Module({
  controllers: [DnsRecordsController],
  providers: [DnsRecordsService],
  exports: [DnsRecordsService],
})
export class EmailOnboardingModule {}
