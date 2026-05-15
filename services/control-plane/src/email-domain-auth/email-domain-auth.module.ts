import { Module } from '@nestjs/common';
import { EmailDomainAuthService } from './email-domain-auth.service.js';
import { EmailDomainAuthController, EmailDomainAuthInternalController } from './email-domain-auth.controller.js';

@Module({
  controllers: [EmailDomainAuthController, EmailDomainAuthInternalController],
  providers: [EmailDomainAuthService],
  exports: [EmailDomainAuthService],
})
export class EmailDomainAuthModule {}
