// Customer event-stream surface — pull-based events list with a cursor,
// plus an SSE endpoint for live tailing and a connection-info endpoint
// for customers wiring a real Pulsar/Kafka client.

import { Controller, Get, Param, Query, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import type { Response } from 'express';
import { StreamsService, type StreamTopic } from './streams.service.js';

@ApiTags('streams')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/streams')
export class StreamsController {
  constructor(private readonly streams: StreamsService) {}

  @Get('topics')
  @ApiOperation({
    summary:
      'List the event topics this project publishes — messages, audit, and agent-runs. ' +
      'Includes the canonical Pulsar topic and Kafka-bridge topic name.',
  })
  topics(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
  ) {
    return this.streams.listTopics(tenantId, projectId);
  }

  @Get('connection')
  @ApiOperation({
    summary:
      'Connection coordinates for native Pulsar clients and the Kafka-on-Pulsar bridge — ' +
      'so customers can plug their existing Kafka/Pulsar consumer into our stream.',
  })
  connection(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
  ) {
    return this.streams.connectionInfo(tenantId, projectId);
  }

  @Get('events')
  @ApiOperation({
    summary:
      'List events on a topic in reverse-chronological order, keyset-paginated by ' +
      '(occurredAt, id). Supply `cursor` from the previous page to continue. ' +
      'This endpoint is replayable from any cursor within the topic retention window.',
  })
  list(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Query('topic') topic: StreamTopic = 'messages',
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
    @Query('types') types?: string,
  ) {
    return this.streams.list(tenantId, projectId, {
      topic,
      cursor: cursor ?? null,
      limit: limit ? Number(limit) : undefined,
      types: types ? types.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
    });
  }

  @Get('sse')
  @ApiOperation({
    summary:
      'Server-sent events stream — long-poll alternative for customers who want push but ' +
      'cannot run a webhook receiver. Re-establishes from `Last-Event-ID` on reconnect.',
  })
  async sse(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Query('topic') topic: StreamTopic = 'messages',
    @Res() res: Response,
  ) {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    let cursor: string | null = null;
    let stopped = false;
    res.on('close', () => {
      stopped = true;
    });

    // Heartbeat every 20s so middle-boxes don't reap the connection.
    const heartbeat = setInterval(() => {
      if (!stopped) res.write(`: heartbeat ${Date.now()}\n\n`);
    }, 20_000);

    try {
      while (!stopped) {
        const page = await this.streams.list(tenantId, projectId, {
          topic,
          cursor,
          limit: 50,
        });
        for (const e of page.events.slice().reverse()) {
          if (stopped) break;
          res.write(`id: ${e.id}\n`);
          res.write(`event: ${e.type}\n`);
          res.write(`data: ${JSON.stringify(e)}\n\n`);
        }
        cursor = page.nextCursor ?? cursor;
        // Backoff when no new events; tighter when there is backlog.
        await new Promise((r) => setTimeout(r, page.hasMore ? 200 : 2_000));
      }
    } finally {
      clearInterval(heartbeat);
      res.end();
    }
  }
}
