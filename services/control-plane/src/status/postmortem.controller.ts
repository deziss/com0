import { Controller, Get, Param, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import type { Response } from 'express';
import { PostmortemService } from './postmortem.service.js';

@ApiTags('status')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('admin/status/incidents/:id/postmortem')
export class PostmortemController {
  constructor(private readonly postmortems: PostmortemService) {}

  @Get()
  @ApiOperation({
    summary:
      'Generate a markdown postmortem skeleton for a resolved incident — populated with the ' +
      'timeline, affected components, severity, duration. Five-whys + action-item tables left ' +
      'as TODOs for the operator.',
  })
  generate(@Param('id') id: string) {
    return this.postmortems.generate(id);
  }

  @Get('download.md')
  @ApiOperation({ summary: 'Same content as `/postmortem`, served as a downloadable .md file.' })
  async download(@Param('id') id: string, @Res() res: Response) {
    const pm = await this.postmortems.generate(id);
    res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="postmortem-${pm.incidentId}.md"`,
    );
    res.send(pm.markdown);
  }
}
