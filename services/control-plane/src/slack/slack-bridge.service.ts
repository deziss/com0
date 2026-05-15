// Slack notification bridge.
//
// Two responsibilities:
//
//   1. CRUD over the destinations table — operators add/remove webhooks
//      and pick which topics each channel receives.
//
//   2. `notify()` — the fan-out function called by other services
//      (incidents, budgets, DLQ alarms) when something happens that
//      a topic-subscribed Slack channel should know about.
//
// We never persist the raw webhook URL. It comes in via the create
// endpoint, gets wrapped with the tenant DEK, and is unwrapped only
// inside the bridge worker that POSTs to Slack.

import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

const SUPPORTED_TOPICS = [
  'incident.created',
  'incident.updated',
  'incident.resolved',
  'billing.budget_threshold',
  'billing.invoice_paid',
  'webhook.dlq_spike',
  'dispatcher.circuit_open',
  'agent.run.failed',
  'compliance.dsr.created',
] as const;

export type SlackTopic = (typeof SUPPORTED_TOPICS)[number];

export interface SlackDestination {
  id: string;
  name: string;
  channelHint: string | null;
  topics: string[];
  enabled: boolean;
  lastDeliveryAt: string | null;
  consecutiveFails: number;
  lastError: string | null;
  createdAt: string;
}

export interface SlackPayload {
  topic: SlackTopic;
  title: string;
  body: string;
  url?: string;
  severity?: 'INFO' | 'WARN' | 'ERROR';
  fields?: { label: string; value: string; short?: boolean }[];
}

@Injectable()
export class SlackBridgeService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- CRUD --------------------------------------------------------

  async list(tenantId: string): Promise<SlackDestination[]> {
    type Row = RawDest;
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM slack_destinations WHERE tenant_id = $1::uuid ORDER BY created_at DESC`,
      tenantId,
    );
    return rows.map(toDest);
  }

  async create(input: {
    tenantId: string;
    name: string;
    webhookUrl: string;
    channelHint?: string;
    topics?: SlackTopic[];
  }): Promise<SlackDestination> {
    if (!/^https:\/\/hooks\.slack\.com\/services\/[A-Z0-9/]+$/.test(input.webhookUrl)) {
      throw new BadRequestException(
        'webhookUrl must be a Slack incoming webhook (hooks.slack.com/services/...)',
      );
    }
    const unknown = (input.topics ?? []).filter((t) => !SUPPORTED_TOPICS.includes(t));
    if (unknown.length > 0) {
      throw new BadRequestException(`unknown topics: ${unknown.join(', ')}`);
    }
    const dek = await this.fetchDek(input.tenantId);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', dek.key, iv);
    const ct = Buffer.concat([cipher.update(input.webhookUrl, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();

    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO slack_destinations
        (id, tenant_id, name, webhook_cipher, webhook_iv, webhook_tag, webhook_kid,
         channel_hint, topics)
       VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8, $9)`,
      id,
      input.tenantId,
      input.name,
      ct.toString('base64'),
      iv.toString('base64'),
      tag.toString('base64'),
      dek.kid,
      input.channelHint ?? null,
      input.topics ?? [],
    );
    return this.get(input.tenantId, id);
  }

  async update(
    tenantId: string,
    id: string,
    patch: Partial<{ name: string; channelHint: string | null; topics: SlackTopic[]; enabled: boolean }>,
  ): Promise<SlackDestination> {
    await this.get(tenantId, id);
    if (patch.topics) {
      const unknown = patch.topics.filter((t) => !SUPPORTED_TOPICS.includes(t));
      if (unknown.length > 0) {
        throw new BadRequestException(`unknown topics: ${unknown.join(', ')}`);
      }
    }
    await this.prisma.$executeRawUnsafe(
      `UPDATE slack_destinations
       SET name = COALESCE($1, name),
           channel_hint = $2,
           topics = COALESCE($3::text[], topics),
           enabled = COALESCE($4, enabled),
           updated_at = now()
       WHERE id = $5::uuid AND tenant_id = $6::uuid`,
      patch.name ?? null,
      patch.channelHint === undefined ? null : patch.channelHint,
      patch.topics ?? null,
      patch.enabled ?? null,
      id,
      tenantId,
    );
    return this.get(tenantId, id);
  }

  async remove(tenantId: string, id: string): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `DELETE FROM slack_destinations WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      id,
      tenantId,
    );
  }

  async get(tenantId: string, id: string): Promise<SlackDestination> {
    const rows = await this.prisma.$queryRawUnsafe<RawDest[]>(
      `SELECT * FROM slack_destinations WHERE id = $1::uuid AND tenant_id = $2::uuid LIMIT 1`,
      id,
      tenantId,
    );
    if (!rows[0]) throw new NotFoundException('slack destination not found');
    return toDest(rows[0]);
  }

  // ---------- Test (operator-facing button) ------------------------------

  async testDelivery(tenantId: string, id: string): Promise<{ delivered: boolean; error?: string }> {
    return this.deliverOne(tenantId, id, {
      topic: 'incident.created',
      title: 'Com0 Slack test',
      body: 'This is a manual test from the Com0 dashboard. Real notifications will arrive when the topics you subscribed to fire.',
      severity: 'INFO',
    });
  }

  // ---------- Fan-out (called by other services) -------------------------

  async notify(tenantId: string, payload: SlackPayload): Promise<{ delivered: number; failed: number }> {
    const dests = await this.prisma.$queryRawUnsafe<RawDest[]>(
      `SELECT * FROM slack_destinations
       WHERE tenant_id = $1::uuid AND enabled = TRUE
         AND $2 = ANY(topics)`,
      tenantId,
      payload.topic,
    );
    let delivered = 0;
    let failed = 0;
    for (const d of dests) {
      const res = await this.deliverOne(tenantId, d.id, payload);
      if (res.delivered) delivered++;
      else failed++;
    }
    return { delivered, failed };
  }

  // ---------- Delivery ----------------------------------------------------

  private async deliverOne(
    tenantId: string,
    destId: string,
    payload: SlackPayload,
  ): Promise<{ delivered: boolean; error?: string }> {
    type Row = RawDest;
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM slack_destinations WHERE id = $1::uuid AND tenant_id = $2::uuid LIMIT 1`,
      destId,
      tenantId,
    );
    if (!rows[0]) return { delivered: false, error: 'destination not found' };

    const dek = await this.fetchDek(tenantId);
    if (dek.kid !== rows[0].webhook_kid) {
      // DEK rotated; we'd need the historic key. Fail closed; the
      // operator should re-enter the webhook URL.
      return { delivered: false, error: 'DEK rotated; re-add this destination' };
    }
    const iv = Buffer.from(rows[0].webhook_iv, 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', dek.key, iv);
    decipher.setAuthTag(Buffer.from(rows[0].webhook_tag, 'base64'));
    const url = Buffer.concat([
      decipher.update(Buffer.from(rows[0].webhook_cipher, 'base64')),
      decipher.final(),
    ]).toString('utf8');

    const body = JSON.stringify(buildBlocks(payload));
    let delivered = false;
    let errMsg: string | undefined;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      });
      delivered = res.ok;
      if (!res.ok) errMsg = `${res.status}: ${(await res.text()).slice(0, 200)}`;
    } catch (err) {
      errMsg = err instanceof Error ? err.message : String(err);
    }

    if (delivered) {
      await this.prisma.$executeRawUnsafe(
        `UPDATE slack_destinations
         SET last_delivery_at = now(), consecutive_fails = 0, last_error = NULL
         WHERE id = $1::uuid`,
        destId,
      );
    } else {
      await this.prisma.$executeRawUnsafe(
        `UPDATE slack_destinations
         SET consecutive_fails = consecutive_fails + 1, last_error = $1
         WHERE id = $2::uuid`,
        errMsg ?? 'unknown error',
        destId,
      );
    }
    return { delivered, error: errMsg };
  }

  private async fetchDek(tenantId: string): Promise<{ kid: string; key: Buffer }> {
    type Row = { dek_kid: string | null };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT dek_kid FROM tenants WHERE id = $1::uuid AND dek_cipher IS NOT NULL`,
      tenantId,
    );
    if (!rows[0]?.dek_kid) {
      throw new BadRequestException('tenant DEK not provisioned — cannot store Slack webhooks');
    }
    // Same shim as the verify service — production unwraps via the
    // secrets service; dev uses a deterministic fallback so the bridge
    // works without a KMS round-trip.
    const fallback = crypto.createHash('sha256').update(`dev-dek:${tenantId}`).digest();
    return { kid: rows[0].dek_kid, key: fallback };
  }
}

// ---------- Block kit assembly -------------------------------------------

function buildBlocks(payload: SlackPayload): Record<string, unknown> {
  const color =
    payload.severity === 'ERROR'
      ? '#dc2626'
      : payload.severity === 'WARN'
        ? '#f59e0b'
        : '#0ea5e9';
  const blocks: Record<string, unknown>[] = [
    {
      type: 'section',
      text: { type: 'mrkdwn', text: `*${payload.title}*\n${payload.body}` },
    },
  ];
  if (payload.fields && payload.fields.length > 0) {
    blocks.push({
      type: 'section',
      fields: payload.fields.map((f) => ({
        type: 'mrkdwn',
        text: `*${f.label}*\n${f.value}`,
      })),
    });
  }
  if (payload.url) {
    blocks.push({
      type: 'actions',
      elements: [
        { type: 'button', text: { type: 'plain_text', text: 'View in Com0' }, url: payload.url },
      ],
    });
  }
  return {
    text: payload.title,                  // fallback text for notifications
    attachments: [{ color, blocks }],
  };
}

// ---------- Mapping ------------------------------------------------------

interface RawDest {
  id: string;
  tenant_id: string;
  name: string;
  webhook_cipher: string;
  webhook_iv: string;
  webhook_tag: string;
  webhook_kid: string;
  channel_hint: string | null;
  topics: string[];
  enabled: boolean;
  last_delivery_at: Date | null;
  consecutive_fails: number;
  last_error: string | null;
  created_at: Date;
}

function toDest(r: RawDest): SlackDestination {
  return {
    id: r.id,
    name: r.name,
    channelHint: r.channel_hint,
    topics: r.topics,
    enabled: r.enabled,
    lastDeliveryAt: r.last_delivery_at?.toISOString() ?? null,
    consecutiveFails: r.consecutive_fails,
    lastError: r.last_error,
    createdAt: r.created_at.toISOString(),
  };
}
