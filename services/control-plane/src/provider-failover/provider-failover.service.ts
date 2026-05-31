import { Injectable, NotFoundException, BadRequestException, ConflictException } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';
import { Audit } from '../audit/audit.interceptor.js';

const VALID_CHANNELS = ['EMAIL', 'SMS', 'WHATSAPP', 'VOICE', 'PUSH', 'RCS'] as const;
const CB_OPEN_THRESHOLD = 5;   // failures before opening circuit
const CB_PROBE_DELAY_MS = 60_000;

@Injectable()
export class ProviderFailoverService {
  constructor(private readonly prisma: PrismaService) {}

  // ── Routing chains ────────────────────────────────────────────────────────

  async listChains(projectId: string, channel?: string) {
    return this.prisma.$queryRawUnsafe<any[]>(
      `SELECT rc.id, rc.channel, rc.name, rc.is_default, rc.is_active, rc.created_at,
              COUNT(s.id)::int AS slot_count
         FROM provider_routing_chains rc
    LEFT JOIN provider_chain_slots s ON s.chain_id = rc.id AND s.enabled = true
        WHERE rc.project_id = $1
          AND ($2::text IS NULL OR rc.channel = $2)
        GROUP BY rc.id ORDER BY rc.channel, rc.is_default DESC, rc.name`,
      projectId, channel ?? null,
    );
  }

  async getChain(id: string, projectId: string) {
    const [chain] = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT * FROM provider_routing_chains WHERE id = $1 AND project_id = $2`, id, projectId,
    );
    if (!chain) throw new NotFoundException('Routing chain not found');
    const slots = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT * FROM provider_chain_slots WHERE chain_id = $1 ORDER BY slot_order, weight DESC`, id,
    );
    return { ...chain, slots };
  }

  @Audit('ROUTING_CHAIN_CREATE', { resourceType: 'ROUTING_CHAIN' })
  async createChain(projectId: string, input: {
    channel: string; name: string; isDefault?: boolean;
  }) {
    if (!VALID_CHANNELS.includes(input.channel as any)) {
      throw new BadRequestException(`Invalid channel: ${input.channel}`);
    }
    if (input.isDefault) {
      await this.prisma.$executeRawUnsafe(
        `UPDATE provider_routing_chains
            SET is_default = false WHERE project_id = $1 AND channel = $2`,
        projectId, input.channel,
      );
    }
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `INSERT INTO provider_routing_chains (project_id, channel, name, is_default)
       VALUES ($1,$2,$3,$4) RETURNING *`,
      projectId, input.channel, input.name, input.isDefault ?? false,
    );
    return row;
  }

  async addSlot(chainId: string, projectId: string, input: {
    slotOrder: number; provider: string; weight?: number;
    destinationFilter?: string; maxRps?: number;
  }) {
    await this.getChain(chainId, projectId);
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `INSERT INTO provider_chain_slots
         (chain_id, slot_order, provider, weight, destination_filter, max_rps)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (chain_id, slot_order, provider) DO UPDATE
         SET weight = EXCLUDED.weight, destination_filter = EXCLUDED.destination_filter,
             max_rps = EXCLUDED.max_rps
       RETURNING *`,
      chainId, input.slotOrder, input.provider, input.weight ?? 100,
      input.destinationFilter ?? null, input.maxRps ?? null,
    );
    return row;
  }

  async removeSlot(slotId: string, chainId: string) {
    await this.prisma.$executeRawUnsafe(
      `DELETE FROM provider_chain_slots WHERE id = $1 AND chain_id = $2`, slotId, chainId,
    );
  }

  // ── Circuit breakers ──────────────────────────────────────────────────────

  async getCircuitState(provider: string, channel: string, projectId: string) {
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT * FROM provider_circuit_breakers
        WHERE provider = $1 AND channel = $2 AND project_id = $3`,
      provider, channel, projectId,
    );
    return row ?? { provider, channel, projectId, state: 'CLOSED', failure_count: 0 };
  }

  async recordSuccess(provider: string, channel: string, projectId: string) {
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO provider_circuit_breakers
         (provider, channel, project_id, state, success_count)
       VALUES ($1,$2,$3,'CLOSED',1)
       ON CONFLICT (provider, channel, project_id) DO UPDATE
         SET success_count  = provider_circuit_breakers.success_count + 1,
             failure_count  = CASE WHEN provider_circuit_breakers.state = 'HALF_OPEN' THEN 0
                                   ELSE provider_circuit_breakers.failure_count END,
             state          = CASE WHEN provider_circuit_breakers.state = 'HALF_OPEN' THEN 'CLOSED'
                                   ELSE provider_circuit_breakers.state END,
             updated_at     = now()`,
      provider, channel, projectId,
    );
  }

  async recordFailure(provider: string, channel: string, projectId: string) {
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `INSERT INTO provider_circuit_breakers
         (provider, channel, project_id, failure_count, last_failure_at)
       VALUES ($1,$2,$3,1,now())
       ON CONFLICT (provider, channel, project_id) DO UPDATE
         SET failure_count   = provider_circuit_breakers.failure_count + 1,
             last_failure_at = now(),
             state = CASE
               WHEN provider_circuit_breakers.failure_count + 1 >= $4 THEN 'OPEN'
               ELSE provider_circuit_breakers.state
             END,
             opened_at = CASE
               WHEN provider_circuit_breakers.failure_count + 1 >= $4
                    AND provider_circuit_breakers.state != 'OPEN' THEN now()
               ELSE provider_circuit_breakers.opened_at
             END,
             next_probe_at = CASE
               WHEN provider_circuit_breakers.failure_count + 1 >= $4 THEN now() + interval '60 seconds'
               ELSE provider_circuit_breakers.next_probe_at
             END,
             updated_at = now()
       RETURNING state`,
      provider, channel, projectId, CB_OPEN_THRESHOLD,
    );
    return row;
  }

  async halfOpenIfReady(provider: string, channel: string, projectId: string) {
    await this.prisma.$executeRawUnsafe(
      `UPDATE provider_circuit_breakers
          SET state = 'HALF_OPEN', updated_at = now()
        WHERE provider = $1 AND channel = $2 AND project_id = $3
          AND state = 'OPEN' AND next_probe_at <= now()`,
      provider, channel, projectId,
    );
  }

  async listOpenCircuits(projectId: string) {
    return this.prisma.$queryRawUnsafe<any[]>(
      `SELECT provider, channel, failure_count, opened_at, next_probe_at
         FROM provider_circuit_breakers
        WHERE project_id = $1 AND state IN ('OPEN','HALF_OPEN')
        ORDER BY opened_at`,
      projectId,
    );
  }

  async manualReset(provider: string, channel: string, projectId: string) {
    await this.prisma.$executeRawUnsafe(
      `UPDATE provider_circuit_breakers
          SET state = 'CLOSED', failure_count = 0, success_count = 0,
              opened_at = NULL, next_probe_at = NULL, updated_at = now()
        WHERE provider = $1 AND channel = $2 AND project_id = $3`,
      provider, channel, projectId,
    );
  }

  // ── Cross-project force-open (outage propagation) ─────────────────────────
  //
  // Used by the carrier-outages module: when a provider-wide outage is
  // declared, we trip every project's circuit for that (provider, channel)
  // so dispatchers skip the bad upstream and fail over to the next slot
  // in each tenant's routing chain. Projects that have never used the
  // provider have no row here — that's fine, they're not currently routed
  // there. When they first try to send during the outage they'll hit
  // recordFailure() and open their own breaker.

  async forceOpenAcrossProjects(provider: string, channel: string, reason: string): Promise<number> {
    const n = await this.prisma.$executeRawUnsafe(
      `UPDATE provider_circuit_breakers
          SET state          = 'OPEN',
              opened_at      = COALESCE(opened_at, now()),
              next_probe_at  = now() + interval '300 seconds',
              last_failure_at = now(),
              updated_at     = now()
        WHERE provider = $1 AND channel = $2
          AND state <> 'OPEN'`,
      provider, channel,
    );
    // Switch log: stamp a single project-agnostic NULL-projectId row so
    // the audit dashboard shows the outage-triggered trip alongside
    // organic failover events. Recorded once per (provider, channel)
    // tuple, not per project, to avoid log spam during a big outage.
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO provider_switch_events
         (project_id, channel, from_provider, to_provider, reason)
       VALUES (NULL, $1, $2, $2, $3)`,
      channel, provider, `outage:${reason.slice(0, 200)}`,
    ).catch(() => undefined);
    return Number(n) || 0;
  }

  async forceCloseAcrossProjects(provider: string, channel: string): Promise<number> {
    const n = await this.prisma.$executeRawUnsafe(
      `UPDATE provider_circuit_breakers
          SET state         = 'HALF_OPEN',
              next_probe_at = now(),
              updated_at    = now()
        WHERE provider = $1 AND channel = $2
          AND state = 'OPEN'`,
      provider, channel,
    );
    // Go to HALF_OPEN, not CLOSED. The next successful send through each
    // project's dispatcher flips it the rest of the way (recordSuccess
    // already handles that transition). This preserves "trust but verify"
    // when the outage notice is lifted before the provider is actually
    // healthy.
    return Number(n) || 0;
  }

  // ── Switch events ─────────────────────────────────────────────────────────

  async logSwitch(projectId: string, input: {
    channel: string; fromProvider?: string; toProvider: string;
    reason: string; messageId?: string; slotOrder?: number;
  }) {
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO provider_switch_events
         (project_id, channel, message_id, from_provider, to_provider, reason, slot_order)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      projectId, input.channel, input.messageId ?? null,
      input.fromProvider ?? null, input.toProvider, input.reason, input.slotOrder ?? null,
    );
  }

  async switchStats(projectId: string, from: Date, to: Date) {
    return this.prisma.$queryRawUnsafe<any[]>(
      `SELECT channel, to_provider, reason, COUNT(*)::int AS switches
         FROM provider_switch_events
        WHERE project_id = $1 AND created_at BETWEEN $2 AND $3
        GROUP BY channel, to_provider, reason ORDER BY switches DESC`,
      projectId, from, to,
    );
  }
}
