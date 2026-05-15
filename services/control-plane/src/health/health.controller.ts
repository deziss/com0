import { Controller, Get } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../common/prisma.service.js';

interface ComponentStatus {
  name: string;
  status: 'OPERATIONAL' | 'DEGRADED' | 'DOWN';
  latencyMs?: number;
  error?: string;
}

@ApiTags('health')
@Controller('health')
export class HealthController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cfg: ConfigService,
  ) {}

  @Get()
  async live() {
    return { status: 'ok', service: 'com0-control-plane', ts: new Date().toISOString() };
  }

  @Get('ready')
  async ready() {
    const checks: Record<string, 'ok' | 'fail'> = {};
    try {
      await this.prisma.$queryRaw`SELECT 1`;
      checks.postgres = 'ok';
    } catch {
      checks.postgres = 'fail';
    }
    const ready = Object.values(checks).every((v) => v === 'ok');
    return { ready, checks };
  }

  /**
   * Aggregated platform status — what the public Status page renders. We
   * probe the dependent services in parallel and grade the result. Pure
   * read-only and unauthenticated; expose at /health/status so it's also
   * scrape-friendly for external uptime monitors.
   */
  @Get('status')
  async status() {
    const checks = await Promise.all([
      this.checkPostgres(),
      this.checkAIPlane(),
      this.checkRealtime(),
      this.checkInbound(),
    ]);
    const overall = checks.every((c) => c.status === 'OPERATIONAL')
      ? 'OPERATIONAL'
      : checks.some((c) => c.status === 'DOWN')
        ? 'DEGRADED'
        : 'DEGRADED';
    return { overall, components: checks, observedAt: new Date().toISOString() };
  }

  private async checkPostgres(): Promise<ComponentStatus> {
    const start = Date.now();
    try {
      await this.prisma.$queryRaw`SELECT 1`;
      return { name: 'control-plane:postgres', status: 'OPERATIONAL', latencyMs: Date.now() - start };
    } catch (e) {
      return { name: 'control-plane:postgres', status: 'DOWN', error: (e as Error).message };
    }
  }

  private checkAIPlane(): Promise<ComponentStatus> {
    const url = this.cfg.get<string>('AI_PLANE_URL') ?? 'http://localhost:5000';
    return ping(`${url.replace(/\/$/, '')}/health`, 'ai-plane');
  }

  private checkRealtime(): Promise<ComponentStatus> {
    const url = this.cfg.get<string>('REALTIME_URL') ?? 'http://localhost:4000';
    return ping(`${url.replace(/\/$/, '')}/health`, 'realtime-hub');
  }

  private checkInbound(): Promise<ComponentStatus> {
    const url = this.cfg.get<string>('INBOUND_RECEIVER_URL') ?? 'http://localhost:4100';
    return ping(`${url.replace(/\/$/, '')}/health`, 'inbound-receiver');
  }
}

async function ping(url: string, name: string): Promise<ComponentStatus> {
  const start = Date.now();
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
    const latencyMs = Date.now() - start;
    if (!res.ok) {
      return { name, status: 'DOWN', latencyMs, error: `status ${res.status}` };
    }
    return {
      name,
      status: latencyMs > 1000 ? 'DEGRADED' : 'OPERATIONAL',
      latencyMs,
    };
  } catch (e) {
    return { name, status: 'DOWN', error: (e as Error).message };
  }
}
