// Public tracking endpoints. No auth — recipients aren't tenant users.
//
// Both endpoints return fast (< 5 ms typical), record the event in the
// background, and never reveal validation failures to the client.

import { BadRequestException, Controller, Get, Headers, Param, Query, Res } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { EmailTrackingService } from './tracking.service.js';

@ApiTags('email-tracking')
@Controller('track')
export class EmailTrackingController {
  constructor(private readonly tracking: EmailTrackingService) {}

  @Get('open/:token.gif')
  @ApiOperation({
    summary:
      'Open-tracking pixel. Returns a 1x1 transparent GIF; records a READ event on the ' +
      'underlying message. Always 200s — never leaks "invalid token" to the recipient.',
  })
  async open(
    @Param('token') token: string,
    @Headers('user-agent') userAgent: string | undefined,
    @Res() res: Response,
  ) {
    const gif = await this.tracking.handleOpen(token, userAgent);
    res.setHeader('Content-Type', 'image/gif');
    res.setHeader('Content-Length', String(gif.length));
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.send(gif);
  }

  @Get('click/:token')
  @ApiOperation({
    summary:
      'Click-tracking redirect. Validates the signed token, records a CLICKED event, and 302s ' +
      'to the original URL passed via `?u=<base64url>`.',
  })
  async click(
    @Param('token') token: string,
    @Query('u') encodedUrl: string,
    @Res() res: Response,
  ) {
    if (!encodedUrl) throw new BadRequestException('missing u');
    const { redirectTo } = await this.tracking.handleClick(token, encodedUrl);
    res.setHeader('Cache-Control', 'no-store');
    // 302 not 301 — we don't want browsers caching the redirect, so
    // every click goes through us for accurate counts.
    res.redirect(302, redirectTo);
  }
}
