import { Module } from '@nestjs/common';
import { ResellerAccountsService } from './reseller-accounts.service.js';
import { ResellerAccountsController } from './reseller-accounts.controller.js';

@Module({
  controllers: [ResellerAccountsController],
  providers: [ResellerAccountsService],
  exports: [ResellerAccountsService],
})
export class ResellerAccountsModule {}
