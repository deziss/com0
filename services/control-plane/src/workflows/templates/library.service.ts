// Pre-built workflow templates.
//
// Customers shouldn't have to build a "send a welcome email, wait 3
// days, send a follow-up if they haven't logged in" workflow from
// scratch — every B2B SaaS team needs five flavors of that. We ship
// a library of starter templates the operator clones into their
// project and customizes.
//
// We keep the catalog in code rather than a DB table for the same
// reason as the rate cards: PR + git history is the audit trail,
// every install gets the same set, and the AI plane can reason about
// templates by name in operator chats.

import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../../common/prisma.service.js';

export type WorkflowCategory =
  | 'ONBOARDING'
  | 'TRANSACTIONAL'
  | 'WIN_BACK'
  | 'SUPPORT'
  | 'AUTH'
  | 'ABANDONED_CART'
  | 'NPS_LIFECYCLE';

export interface WorkflowTemplateNode {
  id: string;
  type: 'TRIGGER' | 'WAIT' | 'BRANCH' | 'SEND' | 'TAG' | 'WEBHOOK' | 'AGENT';
  config: Record<string, unknown>;
}

export interface WorkflowTemplateEdge {
  from: string;
  to: string;
  // Optional condition expression for BRANCH outputs.
  when?: string;
}

export interface WorkflowTemplateSpec {
  id: string;
  name: string;
  category: WorkflowCategory;
  shortDescription: string;
  longDescription: string;
  tags: string[];
  // Channels this template assumes are enabled.
  requiredChannels: ('EMAIL' | 'SMS' | 'WHATSAPP' | 'PUSH' | 'VOICE')[];
  estimatedSetupMinutes: number;
  nodes: WorkflowTemplateNode[];
  edges: WorkflowTemplateEdge[];
}

const LIBRARY: WorkflowTemplateSpec[] = [
  {
    id: 'welcome-3-touch',
    name: 'Three-touch welcome series',
    category: 'ONBOARDING',
    shortDescription: 'Email at signup, SMS at +1d if logged in, value email at +3d.',
    longDescription:
      'Standard B2B onboarding. The first email goes immediately. After 24 hours we branch on ' +
      'whether the user has signed in: if yes, send a "what next?" SMS; if no, send a magic ' +
      'sign-in link email. The third touch at day 3 is unconditional — a value-prop email ' +
      'that links to your top-converting feature page.',
    tags: ['signup', 'lifecycle'],
    requiredChannels: ['EMAIL', 'SMS'],
    estimatedSetupMinutes: 8,
    nodes: [
      { id: 'trigger', type: 'TRIGGER', config: { event: 'user.signed_up' } },
      {
        id: 'welcome-email',
        type: 'SEND',
        config: { channel: 'EMAIL', templateSlug: 'welcome-immediate' },
      },
      { id: 'wait-1d', type: 'WAIT', config: { duration: 'P1D' } },
      {
        id: 'has-signed-in',
        type: 'BRANCH',
        config: {
          condition: 'contact.attributes.signedInAt != null',
        },
      },
      {
        id: 'sms-engaged',
        type: 'SEND',
        config: { channel: 'SMS', templateSlug: 'welcome-engaged-sms' },
      },
      {
        id: 'magic-link-email',
        type: 'SEND',
        config: { channel: 'EMAIL', templateSlug: 'welcome-magic-link' },
      },
      { id: 'wait-2d', type: 'WAIT', config: { duration: 'P2D' } },
      {
        id: 'value-email',
        type: 'SEND',
        config: { channel: 'EMAIL', templateSlug: 'welcome-value-prop' },
      },
    ],
    edges: [
      { from: 'trigger', to: 'welcome-email' },
      { from: 'welcome-email', to: 'wait-1d' },
      { from: 'wait-1d', to: 'has-signed-in' },
      { from: 'has-signed-in', to: 'sms-engaged', when: 'true' },
      { from: 'has-signed-in', to: 'magic-link-email', when: 'false' },
      { from: 'sms-engaged', to: 'wait-2d' },
      { from: 'magic-link-email', to: 'wait-2d' },
      { from: 'wait-2d', to: 'value-email' },
    ],
  },
  {
    id: 'cart-abandon-90min',
    name: 'Cart abandon — 90-minute nudge',
    category: 'ABANDONED_CART',
    shortDescription:
      'Email at +90 min, SMS at +24h with $5 off, second-chance email at +3d.',
    longDescription:
      'Recovers ~6–12% of abandoned carts on most stores. The 90-min wait is the sweet spot ' +
      'between "remind them while it\'s fresh" and "wait long enough they\'ve actually left". ' +
      'The day-1 SMS with a discount is the highest-converting touch and is the only step ' +
      'with a code attached.',
    tags: ['ecommerce', 'recovery'],
    requiredChannels: ['EMAIL', 'SMS'],
    estimatedSetupMinutes: 12,
    nodes: [
      { id: 'trigger', type: 'TRIGGER', config: { event: 'cart.abandoned' } },
      { id: 'wait-90m', type: 'WAIT', config: { duration: 'PT90M' } },
      {
        id: 'first-email',
        type: 'SEND',
        config: { channel: 'EMAIL', templateSlug: 'cart-recovery-1' },
      },
      { id: 'wait-1d', type: 'WAIT', config: { duration: 'P1D' } },
      {
        id: 'discount-sms',
        type: 'SEND',
        config: { channel: 'SMS', templateSlug: 'cart-recovery-2-sms' },
      },
      { id: 'wait-2d', type: 'WAIT', config: { duration: 'P2D' } },
      {
        id: 'final-email',
        type: 'SEND',
        config: { channel: 'EMAIL', templateSlug: 'cart-recovery-3-final' },
      },
    ],
    edges: [
      { from: 'trigger', to: 'wait-90m' },
      { from: 'wait-90m', to: 'first-email' },
      { from: 'first-email', to: 'wait-1d' },
      { from: 'wait-1d', to: 'discount-sms' },
      { from: 'discount-sms', to: 'wait-2d' },
      { from: 'wait-2d', to: 'final-email' },
    ],
  },
  {
    id: 'otp-fallback',
    name: 'OTP with channel fallback',
    category: 'AUTH',
    shortDescription: 'Try SMS first, fall back to voice call after 60 s, then email.',
    longDescription:
      'Improves OTP delivery success on flaky carriers. We send SMS, wait 60 s, branch on ' +
      'whether the verify token has been redeemed; if not, place a TTS voice call reading the ' +
      'code aloud. Email is the last-resort fallback for users on bad reception.',
    tags: ['auth', 'fallback'],
    requiredChannels: ['SMS', 'VOICE', 'EMAIL'],
    estimatedSetupMinutes: 5,
    nodes: [
      { id: 'trigger', type: 'TRIGGER', config: { event: 'otp.requested' } },
      {
        id: 'send-sms',
        type: 'SEND',
        config: { channel: 'SMS', templateSlug: 'otp-sms' },
      },
      { id: 'wait-1m', type: 'WAIT', config: { duration: 'PT1M' } },
      {
        id: 'verified-yet',
        type: 'BRANCH',
        config: { condition: 'verify.status == "VERIFIED"' },
      },
      { id: 'done', type: 'TAG', config: { tags: ['otp.delivered.sms'] } },
      {
        id: 'voice-call',
        type: 'SEND',
        config: { channel: 'VOICE', templateSlug: 'otp-voice' },
      },
      { id: 'wait-30s', type: 'WAIT', config: { duration: 'PT30S' } },
      {
        id: 'still-pending',
        type: 'BRANCH',
        config: { condition: 'verify.status == "VERIFIED"' },
      },
      {
        id: 'fallback-email',
        type: 'SEND',
        config: { channel: 'EMAIL', templateSlug: 'otp-email' },
      },
    ],
    edges: [
      { from: 'trigger', to: 'send-sms' },
      { from: 'send-sms', to: 'wait-1m' },
      { from: 'wait-1m', to: 'verified-yet' },
      { from: 'verified-yet', to: 'done', when: 'true' },
      { from: 'verified-yet', to: 'voice-call', when: 'false' },
      { from: 'voice-call', to: 'wait-30s' },
      { from: 'wait-30s', to: 'still-pending' },
      { from: 'still-pending', to: 'done', when: 'true' },
      { from: 'still-pending', to: 'fallback-email', when: 'false' },
    ],
  },
  {
    id: 'support-resolved-csat',
    name: 'Post-resolution CSAT',
    category: 'SUPPORT',
    shortDescription: 'Wait 30 min after resolution, send CSAT, escalate detractors.',
    longDescription:
      'When the routing service emits `conversation.resolved`, we wait 30 min (long enough ' +
      'for any "actually one more thing" follow-ups), send a CSAT, and branch on the score: ' +
      'detractors (≤ 2) get a webhook to your Zendesk so a manager can reach out personally.',
    tags: ['support', 'csat'],
    requiredChannels: ['EMAIL'],
    estimatedSetupMinutes: 6,
    nodes: [
      { id: 'trigger', type: 'TRIGGER', config: { event: 'conversation.resolved' } },
      { id: 'wait-30m', type: 'WAIT', config: { duration: 'PT30M' } },
      {
        id: 'send-csat',
        type: 'SEND',
        config: { channel: 'EMAIL', templateSlug: 'csat-post-resolution' },
      },
      {
        id: 'await-response',
        type: 'WAIT',
        config: { event: 'survey.responded', timeout: 'P3D' },
      },
      {
        id: 'score-branch',
        type: 'BRANCH',
        config: { condition: 'survey.score <= 2' },
      },
      {
        id: 'escalate',
        type: 'WEBHOOK',
        config: { topic: 'support.detractor', includeFields: ['conversationId', 'contactId', 'score', 'comment'] },
      },
      { id: 'tag-promoter', type: 'TAG', config: { tags: ['csat.promoter'] } },
    ],
    edges: [
      { from: 'trigger', to: 'wait-30m' },
      { from: 'wait-30m', to: 'send-csat' },
      { from: 'send-csat', to: 'await-response' },
      { from: 'await-response', to: 'score-branch' },
      { from: 'score-branch', to: 'escalate', when: 'true' },
      { from: 'score-branch', to: 'tag-promoter', when: 'false' },
    ],
  },
  {
    id: 'win-back-30d',
    name: '30-day inactive win-back',
    category: 'WIN_BACK',
    shortDescription: 'Reactivate users who haven\'t signed in for 30+ days.',
    longDescription:
      'Eligibility computed from the smart-segment service: contacts whose `signedInAt` is ' +
      'older than 30 days, with consent for at least one of email/SMS. We send a value email ' +
      'at day 0, an exclusive offer at day 3, and a "we\'re here when you\'re ready" final at ' +
      'day 7 before flipping the contact to a "dormant" segment.',
    tags: ['retention', 'lifecycle'],
    requiredChannels: ['EMAIL'],
    estimatedSetupMinutes: 10,
    nodes: [
      {
        id: 'trigger',
        type: 'TRIGGER',
        config: { kind: 'SCHEDULED', cron: '0 9 * * *', segment: 'inactive-30d' },
      },
      {
        id: 'value-email',
        type: 'SEND',
        config: { channel: 'EMAIL', templateSlug: 'winback-value' },
      },
      { id: 'wait-3d', type: 'WAIT', config: { duration: 'P3D' } },
      {
        id: 'offer-email',
        type: 'SEND',
        config: { channel: 'EMAIL', templateSlug: 'winback-offer' },
      },
      { id: 'wait-4d', type: 'WAIT', config: { duration: 'P4D' } },
      {
        id: 'final-email',
        type: 'SEND',
        config: { channel: 'EMAIL', templateSlug: 'winback-goodbye' },
      },
      { id: 'mark-dormant', type: 'TAG', config: { tags: ['dormant'] } },
    ],
    edges: [
      { from: 'trigger', to: 'value-email' },
      { from: 'value-email', to: 'wait-3d' },
      { from: 'wait-3d', to: 'offer-email' },
      { from: 'offer-email', to: 'wait-4d' },
      { from: 'wait-4d', to: 'final-email' },
      { from: 'final-email', to: 'mark-dormant' },
    ],
  },
];

@Injectable()
export class WorkflowTemplateLibraryService {
  constructor(private readonly prisma: PrismaService) {}

  list(category?: WorkflowCategory): WorkflowTemplateSpec[] {
    return category ? LIBRARY.filter((t) => t.category === category) : LIBRARY;
  }

  get(id: string): WorkflowTemplateSpec {
    const found = LIBRARY.find((t) => t.id === id);
    if (!found) throw new NotFoundException(`workflow template "${id}" not found`);
    return found;
  }

  // Clone a template into the tenant's workflow table. The clone gets
  // a fresh UUID per node so multiple installs don't collide; everything
  // else (config, edges) is copied verbatim. The operator then edits in
  // the visual builder before activating.
  async clone(input: { tenantId: string; projectId: string; templateId: string; nameOverride?: string }): Promise<{ workflowId: string }> {
    const spec = this.get(input.templateId);
    const idMap = new Map<string, string>();
    for (const n of spec.nodes) idMap.set(n.id, crypto.randomUUID());

    const nodes = spec.nodes.map((n) => ({
      id: idMap.get(n.id)!,
      legacyId: n.id,
      type: n.type,
      config: n.config,
    }));
    const edges = spec.edges.map((e) => ({
      from: idMap.get(e.from)!,
      to: idMap.get(e.to)!,
      when: e.when ?? null,
    }));

    const workflowId = crypto.randomUUID();
    try {
      await this.prisma.$executeRawUnsafe(
        `INSERT INTO workflows
           (id, tenant_id, project_id, name, description, status, dsl_json)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, 'DRAFT', $6::jsonb)`,
        workflowId,
        input.tenantId,
        input.projectId,
        input.nameOverride ?? spec.name,
        spec.longDescription,
        JSON.stringify({ nodes, edges, source: spec.id }),
      );
    } catch (err) {
      // The workflows table may not exist in dev — surface a clean error
      // so the dashboard can render a friendlier message.
      throw new BadRequestException(
        `failed to clone template: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return { workflowId };
  }
}
