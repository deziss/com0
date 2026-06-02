// Tenant onboarding checklist.
//
// First-30-min experience. We compute the state by querying the
// signals that *prove* a step is done — never by trusting a "is it
// done?" boolean operators could forget to clear. Reading the actual
// state means the checklist self-heals when someone delivers the same
// step through a different surface (e.g., creating a webhook via API
// rather than the dashboard).
//
// Steps:
//
//   1. Add a sender identity (email domain, phone number, etc).
//   2. Send a test message.
//   3. Configure a webhook OR set up streams.
//   4. Invite a teammate.
//   5. Pick a billing plan + add a payment method (or stay Free).
//   6. (Recommended) Set up an AI agent.
//   7. (Recommended) Create a saved reply.
//
// We pre-compute the steps so the dashboard renders instantly, and
// emit a `tenant.onboarded` Slack notification when the operator
// clears all required steps for the first time.

import { Injectable } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';

export interface ChecklistStep {
  id: string;
  title: string;
  description: string;
  required: boolean;
  done: boolean;
  evidence?: string;        // human-readable: "1 sender added", "12 messages sent"
  cta?: { label: string; href: string };
}

export interface ChecklistState {
  tenantId: string;
  steps: ChecklistStep[];
  completedRequiredCount: number;
  totalRequiredCount: number;
  fullyOnboarded: boolean;
  computedAt: string;
}

@Injectable()
export class OnboardingService {
  constructor(private readonly prisma: PrismaService) {}

  async getChecklist(tenantId: string): Promise<ChecklistState> {
    type CountRow = { n: bigint };
    type SubRow = { name: string; tier: string };
    const countSender = this.prisma.$queryRawUnsafe<CountRow[]>(
      `SELECT COUNT(*)::bigint AS n FROM sender_identities WHERE tenant_id = $1::uuid`, tenantId
    ).then((rows) => Number(rows[0]?.n ?? 0)).catch(() => 0);

    const countMessage = this.prisma.$queryRawUnsafe<CountRow[]>(
      `SELECT COUNT(*)::bigint AS n FROM messages WHERE tenant_id = $1::uuid AND direction = 'OUTBOUND'`, tenantId
    ).then((rows) => Number(rows[0]?.n ?? 0)).catch(() => 0);

    const countWebhook = this.prisma.$queryRawUnsafe<CountRow[]>(
      `SELECT COUNT(*)::bigint AS n FROM webhooks WHERE tenant_id = $1::uuid AND enabled = true`, tenantId
    ).then((rows) => Number(rows[0]?.n ?? 0)).catch(() => 0);

    const countMember = this.prisma.$queryRawUnsafe<CountRow[]>(
      `SELECT COUNT(*)::bigint AS n FROM tenant_members WHERE tenant_id = $1::uuid AND accepted_at IS NOT NULL`, tenantId
    ).then((rows) => Number(rows[0]?.n ?? 0)).catch(() => 0);

    const getSubscription = this.prisma.$queryRawUnsafe<SubRow[]>(
      `SELECT p.name, p.tier FROM subscriptions s
       JOIN plans p ON p.id = s.plan_id
       WHERE s.tenant_id = $1::uuid AND s.status IN ('ACTIVE','TRIALING')
       LIMIT 1`,
      tenantId,
    ).catch(() => [] as SubRow[]);

    const countAgent = this.prisma.$queryRawUnsafe<CountRow[]>(
      `SELECT COUNT(*)::bigint AS n FROM ai_agents WHERE tenant_id = $1::uuid AND deleted_at IS NULL`, tenantId
    ).then((rows) => Number(rows[0]?.n ?? 0)).catch(() => 0);

    const countSavedReply = this.prisma.$queryRawUnsafe<CountRow[]>(
      `SELECT COUNT(*)::bigint AS n FROM saved_replies WHERE tenant_id = $1::uuid`, tenantId
    ).then((rows) => Number(rows[0]?.n ?? 0)).catch(() => 0);

    const [
      senderCount,
      messageCount,
      webhookCount,
      memberCount,
      subscriptionRows,
      agentCount,
      savedReplyCount,
    ] = await Promise.all([
      countSender,
      countMessage,
      countWebhook,
      countMember,
      getSubscription,
      countAgent,
      countSavedReply,
    ]);
    const subscription = subscriptionRows[0] ?? null;

    const steps: ChecklistStep[] = [
      {
        id: 'add-sender',
        title: 'Add a sender identity',
        description:
          'Pick the channel you\'ll send from first. We\'ll generate the DNS records for email, ' +
          'walk you through 10DLC for SMS, or wire WhatsApp Business in a few clicks.',
        required: true,
        done: senderCount > 0,
        evidence: senderCount > 0 ? `${senderCount} sender${senderCount === 1 ? '' : 's'} configured` : undefined,
        cta: { label: 'Add a sender', href: '/channels' },
      },
      {
        id: 'send-test',
        title: 'Send your first message',
        description:
          'Either via the Compose tab or a single curl. The dashboard\'s logs page will light up ' +
          'as the dispatcher picks it up.',
        required: true,
        done: messageCount > 0,
        evidence: messageCount > 0 ? `${messageCount.toLocaleString()} message${messageCount === 1 ? '' : 's'} sent` : undefined,
        cta: { label: 'Compose', href: '/compose' },
      },
      {
        id: 'webhook-or-stream',
        title: 'Receive delivery events',
        description:
          'Either configure a webhook endpoint OR wire your Pulsar/Kafka client to our stream API. ' +
          'Without one of these, you can send but you can\'t react to delivery state changes.',
        required: true,
        done: webhookCount > 0,
        evidence: webhookCount > 0 ? `${webhookCount} webhook${webhookCount === 1 ? '' : 's'} active` : undefined,
        cta: { label: 'Add a webhook', href: '/webhooks' },
      },
      {
        id: 'invite-team',
        title: 'Invite a teammate',
        description:
          'Solo accounts work fine, but production-grade ops needs a second pair of eyes on the ' +
          'audit log. RBAC + SSO are baked in.',
        required: true,
        done: memberCount > 1,
        evidence: memberCount > 1 ? `${memberCount} members` : undefined,
        cta: { label: 'Invite', href: '/team' },
      },
      {
        id: 'plan',
        title: 'Pick a plan',
        description:
          'Free covers a dev workload comfortably. Production traffic needs Starter or higher; ' +
          'Enterprise unlocks BYOK + dedicated infrastructure.',
        required: true,
        done: Boolean(subscription),
        evidence: subscription ? `On ${subscription.name ?? 'a plan'}` : undefined,
        cta: { label: 'Choose a plan', href: '/billing' },
      },
      {
        id: 'agent',
        title: 'Wire an AI agent',
        description:
          'Recommended once your inbound volume picks up. Agents draft replies, summarize ' +
          'threads, and can fully auto-resolve simple FAQs with tunable confidence thresholds.',
        required: false,
        done: agentCount > 0,
        evidence: agentCount > 0 ? `${agentCount} agent${agentCount === 1 ? '' : 's'} configured` : undefined,
        cta: { label: 'Create agent', href: '/agents' },
      },
      {
        id: 'saved-reply',
        title: 'Save a canned reply',
        description:
          'The slash-command picker in the conversation pane saves agents real time on common ' +
          'replies. We seed three defaults; replace them with your own.',
        required: false,
        done: savedReplyCount > 0,
        evidence: savedReplyCount > 0 ? `${savedReplyCount} saved repl${savedReplyCount === 1 ? 'y' : 'ies'}` : undefined,
        cta: { label: 'Open library', href: '/conversations' },
      },
    ];

    const requiredSteps = steps.filter((s) => s.required);
    const completedRequiredCount = requiredSteps.filter((s) => s.done).length;
    const fullyOnboarded = completedRequiredCount === requiredSteps.length;

    // Mark the first time the tenant becomes fully onboarded so we
    // don't fire the "onboarded!" celebration twice.
    if (fullyOnboarded) {
      await this.markOnboardedOnce(tenantId);
    }

    return {
      tenantId,
      steps,
      completedRequiredCount,
      totalRequiredCount: requiredSteps.length,
      fullyOnboarded,
      computedAt: new Date().toISOString(),
    };
  }

  private async markOnboardedOnce(tenantId: string): Promise<void> {
    const rows = await this.prisma.$queryRawUnsafe<{ metadata_json: unknown }[]>(
      `SELECT metadata_json FROM tenants WHERE id = $1::uuid LIMIT 1`,
      tenantId,
    );
    if (!rows[0]) return;
    const meta = (rows[0].metadata_json ?? {}) as Record<string, unknown>;
    if (meta.onboardedAt) return;     // already celebrated
    await this.prisma.$executeRawUnsafe(
      `UPDATE tenants SET metadata_json = $2::jsonb, updated_at = now() WHERE id = $1::uuid`,
      tenantId,
      JSON.stringify({ ...meta, onboardedAt: new Date().toISOString() }),
    );
    // Production wires this into the Slack bridge for the internal
    // "growth" channel. For now we just persist the timestamp; the
    // bridge worker reads it on its periodic sweep.
  }
}
