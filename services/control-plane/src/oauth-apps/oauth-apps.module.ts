import { Module } from '@nestjs/common';
import { OAuthAppsService } from './oauth-apps.service.js';
import {
  OAuthAppsController,
  OAuthAppCatalogController,
  OAuthAuthorizeController,
  OAuthGrantsController,
} from './oauth-apps.controller.js';

@Module({
  controllers: [
    OAuthAppsController,
    OAuthAppCatalogController,
    OAuthAuthorizeController,
    OAuthGrantsController,
  ],
  providers: [OAuthAppsService],
  exports: [OAuthAppsService],
})
export class OAuthAppsModule {}
