import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { verifyWebhook, WebhookVerificationError } from '../src/webhooks.js';

function sign(secret: string, body: string, ts: number): string {
  const v1 = createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex');
  return `t=${ts},v1=${v1}`;
}

describe('verifyWebhook', () => {
  const secret = 'whsec_test';
  const event = { id: 'evt_1', topic: 'message.delivered', occurredAt: '2026-05-03T00:00:00Z', data: {} };
  const body = JSON.stringify(event);
  const now = 1735689600 * 1000; // 2025-01-01

  it('accepts a valid signature', () => {
    const sig = sign(secret, body, 1735689600);
    const out = verifyWebhook({ signingSecret: secret, signatureHeader: sig, body, now: () => now });
    expect(out.id).toBe('evt_1');
  });

  it('rejects a tampered body', () => {
    const sig = sign(secret, body, 1735689600);
    expect(() =>
      verifyWebhook({
        signingSecret: secret,
        signatureHeader: sig,
        body: body + ' ',
        now: () => now,
      }),
    ).toThrow(WebhookVerificationError);
  });

  it('rejects a stale timestamp', () => {
    const oldTs = 1735689600 - 600; // 10 min before "now"
    const sig = sign(secret, body, oldTs);
    expect(() =>
      verifyWebhook({ signingSecret: secret, signatureHeader: sig, body, now: () => now }),
    ).toThrow(/tolerance/);
  });

  it('rejects a wrong secret', () => {
    const sig = sign('other_secret', body, 1735689600);
    expect(() =>
      verifyWebhook({ signingSecret: secret, signatureHeader: sig, body, now: () => now }),
    ).toThrow(/mismatch/);
  });
});
