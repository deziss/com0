import { Module } from '@nestjs/common';
import { TeamController } from './team.controller.js';
import { InvitesModule } from '../invites/invites.module.js';

@Module({
  imports: [InvitesModule],
  controllers: [TeamController],
})
export class TeamModule {}
