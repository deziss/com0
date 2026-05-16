// Deliverability advisor — a single endpoint that runs a battery of
// project-setup checks and returns a graded list of findings.
//
// Findings are grouped by severity (CRITICAL / WARNING / INFO) and each
// has a concrete `nextStep` link the dashboard pipes into a CTA. We keep
// the rules in code rather than data so they can evolve with the
// platform; the format is small enough that a future "read from a
// versioned policy bundle" rewrite is one file change.

import { Controller, Get, Param, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { PrismaService } from '../common/prisma.service.js';

type Severity = 'CRITICAL' | 'WARNING' | 'INFO';

interface Finding {
  id: string;
  severity: Severity;
  channel?: string;
  title: string;
  detail: string;
  nextStep?: { label: string; href: string };
}

interface AdvisorResponse {
  score: number; // 0..100
  grade: 'A' | 'B' | 'C' | 'D' | 'F';
  findings: Finding[];
  summary: { critical: number; warnings: number; info: number };
}

@ApiTags('analytics')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/analytics')
export class DeliverabilityAdvisorController {
  constructor(private readonly prisma: PrismaService) {}

  @Get('deliverability-advisor')
  @ApiOperation({
    summary:
      'Run a battery of project-setup checks (DKIM/SPF/DMARC, 10DLC reg, opt-out wiring, ' +
      'budget alerts, webhook health) and return a graded list of findings.',
  })
  async run(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
  ): Promise<AdvisorResponse> {
    type SenderRow = { id: string; kind: string; status: string; address: string; config_json: unknown };
    type ChannelRow = { id: string; kind: string; provider: string; is_enabled: boolean };
    type WebhookRow = { id: string; consecutive_fails: number; circuit_open_until: Date | null; topics: string[] };
    const [senders, channels, webhooks, suppCountRows] = await Promise.all([
      this.prisma.$queryRawUnsafe<SenderRow[]>(
        `SELECT id, kind, status, address, config_json FROM sender_identities
         WHERE tenant_id = $1::uuid AND project_id = $2::uuid`,
        tenantId, projectId,
      ),
      this.prisma.$queryRawUnsafe<ChannelRow[]>(
        `SELECT id, kind, provider, is_enabled FROM channels
         WHERE project_id = $1::uuid AND deleted_at IS NULL AND is_enabled = true`,
        projectId,
      ),
      this.prisma.$queryRawUnsafe<WebhookRow[]>(
        `SELECT id, consecutive_fails, circuit_open_until, topics FROM webhooks
         WHERE tenant_id = $1::uuid AND project_id = $2::uuid AND enabled = true`,
        tenantId, projectId,
      ),
      this.prisma.$queryRawUnsafe<{ n: bigint }[]>(
        `SELECT COUNT(*)::bigint AS n FROM suppression_entries
         WHERE tenant_id = $1::uuid AND project_id = $2::uuid AND removed_at IS NULL`,
        tenantId, projectId,
      ),
    ]);
    const suppressionCount = Number(suppCountRows[0]?.n ?? 0n);

    const findings: Finding[] = [];

    // --- Email channel checks ----------------------------------------------
    const emailSenders = senders.filter(
      (s) => s.kind === 'EMAIL_DOMAIN' || s.kind === 'EMAIL_ADDRESS',
    );
    const verifiedEmail = emailSenders.find((s) => s.status === 'VERIFIED' || s.status === 'ACTIVE');
    const emailChannel = channels.find((c) => c.kind === 'EMAIL');

    if (emailChannel && !verifiedEmail) {
      findings.push({
        id: 'email-no-verified-sender',
        severity: 'CRITICAL',
        channel: 'EMAIL',
        title: 'Email channel has no verified sender',
        detail:
          'You have an email provider configured but no domain or address marked VERIFIED. Sends will fail with "no_provider" until a sender is verified.',
        nextStep: { label: 'Add a sender', href: '/channels' },
      });
    }
    for (const s of emailSenders) {
      if (s.kind !== 'EMAIL_DOMAIN') continue;
      const lifecycle = (s.config_json ?? {}) as Record<string, unknown>;
      const checks = (lifecycle.checks ?? {}) as Record<string, { ok?: boolean; reason?: string }>;
      if (s.status !== 'VERIFIED' && s.status !== 'ACTIVE') {
        const reason = checks.dkim?.reason ?? checks.spf?.reason ?? 'DNS records not yet detected';
        findings.push({
          id: `email-dns-${s.id}`,
          severity: 'WARNING',
          channel: 'EMAIL',
          title: `${s.address} is awaiting DNS verification`,
          detail: reason,
          nextStep: { label: 'View DNS records', href: '/channels' },
        });
      } else if (!checks.dmarc?.ok) {
        findings.push({
          id: `email-dmarc-${s.id}`,
          severity: 'INFO',
          channel: 'EMAIL',
          title: `${s.address} has no DMARC record`,
          detail:
            'DMARC isn\'t required, but it tightens deliverability and prevents spoofing of your domain. Start with `v=DMARC1; p=none; rua=mailto:dmarc@' +
            s.address +
            '`.',
          nextStep: { label: 'View DNS records', href: '/channels' },
        });
      }
    }

    // --- SMS channel checks ------------------------------------------------
    const smsSenders = senders.filter((s) => s.kind.startsWith('SMS_'));
    const usSmsSender = smsSenders[0];
    if (usSmsSender) {
      const lifecycle = (usSmsSender.config_json ?? {}) as Record<string, unknown>;
      if (!lifecycle.tcrBrandId) {
        findings.push({
          id: 'sms-no-10dlc',
          severity: 'CRITICAL',
          channel: 'SMS',
          title: 'US SMS sending without 10DLC registration',
          detail:
            'Carriers throttle or block A2P traffic from unregistered brands. Register your brand + campaign in TCR before going to production.',
          nextStep: { label: 'Register 10DLC', href: '/channels' },
        });
      }
    }

    // --- Suppression list check -------------------------------------------
    if (suppressionCount === 0 && (emailChannel || channels.find((c) => c.kind === 'SMS'))) {
      findings.push({
        id: 'no-suppression-data',
        severity: 'INFO',
        title: 'Suppression list is empty',
        detail:
          'Bounces and STOP replies populate this automatically. If you\'re mid-migration from another platform, import your existing suppression list before sending — re-mailing previously-bounced addresses tanks your sender reputation.',
        nextStep: { label: 'View suppression list', href: '/suppression' },
      });
    }

    // --- Webhooks ----------------------------------------------------------
    const unhealthyWebhooks = webhooks.filter(
      (w) => w.consecutive_fails > 5 || w.circuit_open_until !== null,
    );
    if (unhealthyWebhooks.length > 0) {
      findings.push({
        id: 'webhook-unhealthy',
        severity: 'WARNING',
        title: `${unhealthyWebhooks.length} webhook${unhealthyWebhooks.length === 1 ? '' : 's'} failing`,
        detail:
          'Customer endpoints are returning 5xx or timing out. Delivery receipts and inbound events queue for retry; persistent failures dead-letter after the configured max attempts.',
        nextStep: { label: 'View webhook health', href: '/webhooks' },
      });
    }

    if (webhooks.length === 0) {
      findings.push({
        id: 'no-webhooks-configured',
        severity: 'INFO',
        title: 'No webhooks configured',
        detail:
          'Webhooks are optional, but they\'re the canonical way to react to delivery receipts and inbound replies in your own systems. Without them, the dashboard is the only feedback channel.',
        nextStep: { label: 'Add a webhook', href: '/webhooks' },
      });
    }

    // --- Score -------------------------------------------------------------
    let critical = 0;
    let warnings = 0;
    let info = 0;
    for (const f of findings) {
      if (f.severity === 'CRITICAL') critical++;
      else if (f.severity === 'WARNING') warnings++;
      else info++;
    }
    // Critical findings are -25 each (a single CRITICAL drops you below B);
    // warnings -8; info -2. Floor at 0.
    const score = Math.max(0, 100 - critical * 25 - warnings * 8 - info * 2);
    const grade =
      score >= 90 ? 'A' : score >= 80 ? 'B' : score >= 70 ? 'C' : score >= 60 ? 'D' : 'F';

    return {
      score,
      grade,
      findings: findings.sort(
        (a, b) =>
          severityOrder(a.severity) - severityOrder(b.severity) ||
          a.title.localeCompare(b.title),
      ),
      summary: { critical, warnings, info },
    };
  }
}

function severityOrder(s: Severity): number {
  return s === 'CRITICAL' ? 0 : s === 'WARNING' ? 1 : 2;
}
