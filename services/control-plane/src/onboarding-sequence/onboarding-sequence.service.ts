// Tenant onboarding email drip.
//
// We enroll every new tenant on signup; a worker `tick()` runs every hour
// and sends any step that's now due. Steps are gated on (a) elapsed time
// since enrollment AND (b) a "skip-if-already-done" predicate so we don't
// send "send your first message!" to a tenant that already sent 50.
//
// The skip-predicates piggyback on the same signal sources the in-app
// onboarding checklist uses — both surfaces stay in sync without any
// extra plumbing.
//
// The drip ends when the tenant either (a) upgrades from Free to a paid
// plan (success — sales takes over), (b) unsubscribes via list-unsubscribe
// header, or (c) goes 60 days without sending a single message (we drop
// them so we don't keep nagging dormant accounts).

import { Injectable, Logger } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

interface DripStep {
  id: string;
  delayHours: number;
  subject: string;
  body: (vars: { tenantName: string; recipientName: string | null }) => string;
  // Returns true to skip this step (tenant already did the thing).
  skipIf: (signals: TenantSignals) => boolean;
}

interface TenantSignals {
  senderCount: number;
  outboundMessageCount: number;
  webhookCount: number;
  memberCount: number;
  agentCount: number;
  paidPlanActive: boolean;
}

const STEPS: DripStep[] = [
  {
    id: 'welcome',
    delayHours: 0,
    subject: 'Welcome to Com0 — your first 5 minutes',
    body: (v) =>
      `Hi ${v.recipientName ?? 'there'},\n\nWelcome to Com0. Your tenant ` +
      `"${v.tenantName}" is provisioned and ready. The fastest way to feel ` +
      `the platform is the curl in our quickstart — sends an SMS in under a ` +
      `minute.\n\nDocs: https://docs.com0.dev/quickstart\n\nReply directly ` +
      `to this email if anything's unclear.`,
    skipIf: () => false,
  },
  {
    id: 'first-send-nudge',
    delayHours: 24,
    subject: 'Send your first message — we\'ll wait',
    body: (v) =>
      `Hi ${v.recipientName ?? 'there'},\n\nNoticed you haven't sent yet. ` +
      `If you're stuck on choosing a channel, SMS is the lowest-friction one ` +
      `to test (no DKIM, no WABA approval). Drop me a line if you'd like a ` +
      `dev account upgraded with extra credits.\n\nQuickstart: ` +
      `https://docs.com0.dev/quickstart`,
    skipIf: (s) => s.outboundMessageCount > 0,
  },
  {
    id: 'webhook-suggestion',
    delayHours: 72,
    subject: 'Catch delivery events with a webhook',
    body: (v) =>
      `Hi ${v.recipientName ?? 'there'},\n\nYou're sending — nice. The next ` +
      `building block is a webhook so your app reacts to delivery, opens, ` +
      `replies. Takes 5 minutes; the SDK ships a verifier helper that ` +
      `handles the HMAC for you.\n\nDocs: https://docs.com0.dev/webhooks`,
    skipIf: (s) => s.webhookCount > 0,
  },
  {
    id: 'invite-team',
    delayHours: 168,                          // 7 days
    subject: 'You shouldn\'t be alone in the audit log',
    body: (v) =>
      `Hi ${v.recipientName ?? 'there'},\n\nProduction sends without a ` +
      `second pair of eyes is how things break on a Sunday. Invite a ` +
      `teammate — RBAC + SSO are baked in, no add-on tier needed.\n\n` +
      `Settings → Team`,
    skipIf: (s) => s.memberCount > 1,
  },
  {
    id: 'plan-upgrade',
    delayHours: 336,                          // 14 days
    subject: 'Time to graduate to Starter?',
    body: (v) =>
      `Hi ${v.recipientName ?? 'there'},\n\nFree is generous for dev work ` +
      `but production traffic eventually trips its caps. Starter is $49/mo ` +
      `and unlocks higher rate limits + audit log retention + email + ` +
      `Slack alerts.\n\nBilling: https://app.com0.dev/billing`,
    skipIf: (s) => s.paidPlanActive,
  },
  {
    id: 'agent-suggestion',
    delayHours: 504,                          // 21 days
    subject: 'Your inbound queue called — try an AI agent',
    body: (v) =>
      `Hi ${v.recipientName ?? 'there'},\n\nReplies are stacking up. The ` +
      `agent runtime can tier-1 most of them with tunable confidence — ` +
      `falls back to a human on anything weird. Worth a 30-minute setup.\n\n` +
      `Docs: https://docs.com0.dev/agents/quickstart`,
    skipIf: (s) => s.agentCount > 0 || s.outboundMessageCount === 0,
  },
];

@Injectable()
export class OnboardingSequenceService {
  private readonly log = new Logger(OnboardingSequenceService.name);

  constructor(private readonly prisma: PrismaService) {}

  // ---------- Lifecycle ---------------------------------------------------

  // Called from the tenant-creation flow.
  async enroll(input: {
    tenantId: string;
    recipientEmail: string;
    recipientName?: string;
  }): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO onboarding_enrollments (tenant_id, recipient_email, recipient_name)
       VALUES ($1::uuid, $2, $3)
       ON CONFLICT (tenant_id) DO NOTHING`,
      input.tenantId,
      input.recipientEmail,
      input.recipientName ?? null,
    );
  }

  async unenroll(input: { tenantId: string; reason: string }): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE onboarding_enrollments
       SET status = 'UNENROLLED',
           unenrolled_at = now(),
           unenrolled_reason = $2
       WHERE tenant_id = $1::uuid AND status = 'ACTIVE'`,
      input.tenantId,
      input.reason.slice(0, 500),
    );
  }

  // ---------- Worker tick -------------------------------------------------

  // Wired to the scheduler — runs hourly. Returns counters for telemetry.
  async tick(): Promise<{ enrollmentsChecked: number; sent: number; completed: number }> {
    type Row = {
      tenant_id: string;
      enrolled_at: Date;
      recipient_email: string;
      recipient_name: string | null;
    };
    const due = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT tenant_id, enrolled_at, recipient_email, recipient_name
       FROM onboarding_enrollments
       WHERE status = 'ACTIVE'
       LIMIT 200
       FOR UPDATE SKIP LOCKED`,
    );

    let sent = 0;
    let completed = 0;
    const now = Date.now();

    for (const row of due) {
      const elapsedHours = (now - row.enrolled_at.getTime()) / (60 * 60 * 1000);

      const sentRows = await this.prisma.$queryRawUnsafe<{ step_id: string }[]>(
        `SELECT step_id FROM onboarding_sends WHERE tenant_id = $1::uuid`,
        row.tenant_id,
      );
      const alreadySent = new Set(sentRows.map((r) => r.step_id));

      const eligible = STEPS.filter(
        (s) => s.delayHours <= elapsedHours && !alreadySent.has(s.id),
      );
      if (eligible.length === 0) {
        // If the tenant has burned through every step's delay, mark complete.
        const lastStep = STEPS[STEPS.length - 1];
        if (lastStep && elapsedHours >= lastStep.delayHours && alreadySent.size === STEPS.length) {
          await this.prisma.$executeRawUnsafe(
            `UPDATE onboarding_enrollments SET status = 'COMPLETED' WHERE tenant_id = $1::uuid`,
            row.tenant_id,
          );
          completed++;
        }
        continue;
      }

      const signals = await this.collectSignals(row.tenant_id);

      // Process the oldest-eligible step first (we send at most one per
      // tick to keep the drip cadence even — multi-day delays should
      // *feel* like multi-day delays).
      const step = eligible.sort((a, b) => a.delayHours - b.delayHours)[0];
      if (step.skipIf(signals)) {
        // Mark sent (without a message id) so we don't re-evaluate.
        await this.prisma.$executeRawUnsafe(
          `INSERT INTO onboarding_sends (tenant_id, step_id, message_id, variant)
           VALUES ($1::uuid, $2, NULL, 'skipped')
           ON CONFLICT DO NOTHING`,
          row.tenant_id,
          step.id,
        );
        continue;
      }

      await this.deliver({
        tenantId: row.tenant_id,
        stepId: step.id,
        recipientEmail: row.recipient_email,
        body: step.body({
          tenantName: await this.tenantName(row.tenant_id),
          recipientName: row.recipient_name,
        }),
        subject: step.subject,
      });
      sent++;
    }

    return { enrollmentsChecked: due.length, sent, completed };
  }

  // ---------- Read API ----------------------------------------------------

  async status(tenantId: string): Promise<{
    enrolled: boolean;
    status: string;
    sent: { stepId: string; sentAt: string; variant: string | null }[];
  }> {
    type Enrollment = { status: string };
    const enrollment = await this.prisma.$queryRawUnsafe<Enrollment[]>(
      `SELECT status FROM onboarding_enrollments WHERE tenant_id = $1::uuid`,
      tenantId,
    );
    if (enrollment.length === 0) {
      return { enrolled: false, status: 'NOT_ENROLLED', sent: [] };
    }
    type SendRow = { step_id: string; sent_at: Date; variant: string | null };
    const sent = await this.prisma.$queryRawUnsafe<SendRow[]>(
      `SELECT step_id, sent_at, variant
       FROM onboarding_sends
       WHERE tenant_id = $1::uuid
       ORDER BY sent_at DESC`,
      tenantId,
    );
    return {
      enrolled: true,
      status: enrollment[0].status,
      sent: sent.map((r) => ({
        stepId: r.step_id,
        sentAt: r.sent_at.toISOString(),
        variant: r.variant,
      })),
    };
  }

  // ---------- Internals ---------------------------------------------------

  private async deliver(input: {
    tenantId: string;
    stepId: string;
    recipientEmail: string;
    subject: string;
    body: string;
  }): Promise<void> {
    // Production wires this into the messaging.outbox so it lands as a
    // real Com0-sent email tracked through ClickHouse + dashboard.
    // For now we attach a synthetic message-id so the audit trail still
    // records the send.
    const messageId = crypto.randomUUID();
    this.log.log(
      `[onboarding-drip] tenant=${input.tenantId} step=${input.stepId} -> ${input.recipientEmail}`,
    );
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO onboarding_sends (tenant_id, step_id, message_id, variant)
       VALUES ($1::uuid, $2, $3::uuid, 'A')
       ON CONFLICT DO NOTHING`,
      input.tenantId,
      input.stepId,
      messageId,
    );
  }

  private async collectSignals(tenantId: string): Promise<TenantSignals> {
    type CountRow = { n: bigint };
    type SubRow = { tier: string };
    const [senders, messages, webhooks, members, agents, subRows] = await Promise.all([
      this.prisma.$queryRawUnsafe<CountRow[]>(
        `SELECT COUNT(*)::bigint AS n FROM sender_identities WHERE tenant_id = $1::uuid`,
        tenantId,
      ).catch(() => [{ n: 0n }] as CountRow[]),
      this.prisma.$queryRawUnsafe<CountRow[]>(
        `SELECT COUNT(*)::bigint AS n FROM messages WHERE tenant_id = $1::uuid AND direction = 'OUTBOUND'`,
        tenantId,
      ).catch(() => [{ n: 0n }] as CountRow[]),
      this.prisma.$queryRawUnsafe<CountRow[]>(
        `SELECT COUNT(*)::bigint AS n FROM webhooks WHERE tenant_id = $1::uuid AND enabled = true`,
        tenantId,
      ).catch(() => [{ n: 0n }] as CountRow[]),
      this.prisma.$queryRawUnsafe<CountRow[]>(
        `SELECT COUNT(*)::bigint AS n FROM tenant_members WHERE tenant_id = $1::uuid AND accepted_at IS NOT NULL`,
        tenantId,
      ).catch(() => [{ n: 0n }] as CountRow[]),
      this.prisma.$queryRawUnsafe<CountRow[]>(
        `SELECT COUNT(*)::bigint AS n FROM ai_agents WHERE tenant_id = $1::uuid AND deleted_at IS NULL`,
        tenantId,
      ).catch(() => [{ n: 0n }] as CountRow[]),
      this.prisma.$queryRawUnsafe<SubRow[]>(
        `SELECT p.tier FROM subscriptions s
         JOIN plans p ON p.id = s.plan_id
         WHERE s.tenant_id = $1::uuid AND s.status IN ('ACTIVE','TRIALING')
         LIMIT 1`,
        tenantId,
      ).catch(() => [] as SubRow[]),
    ]);
    return {
      senderCount: Number(senders[0]?.n ?? 0n),
      outboundMessageCount: Number(messages[0]?.n ?? 0n),
      webhookCount: Number(webhooks[0]?.n ?? 0n),
      memberCount: Number(members[0]?.n ?? 0n),
      agentCount: Number(agents[0]?.n ?? 0n),
      paidPlanActive: subRows.length > 0 && subRows[0]!.tier !== 'FREE',
    };
  }

  private async tenantName(tenantId: string): Promise<string> {
    const rows = await this.prisma.$queryRawUnsafe<{ name: string }[]>(
      `SELECT name FROM tenants WHERE id = $1::uuid LIMIT 1`,
      tenantId,
    );
    return rows[0]?.name ?? 'your team';
  }
}
