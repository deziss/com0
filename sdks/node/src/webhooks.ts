/**
 * Webhook signature verification.
 *
 * Com0 signs every webhook with HMAC-SHA256 over the raw request body. Customers
 * must verify the signature *before* trusting the payload. Replay protection
 * is enforced via a 5-minute timestamp tolerance window.
 *
 * During a signing-secret rotation we emit multiple `v1=` values in the same
 * header separated by spaces (`t=…,v1=sigA v1=sigB`). The verifier accepts the
 * payload when *any* signing secret produces *any* of those signatures so a
 * customer mid-rotation can verify with both their old + new secret.
 *
 * Usage (Express-style):
 *
 *   import { verifyWebhook, expressWebhookMiddleware } from '@com0/sdk/webhooks';
 *
 *   // Option A — one-liner middleware:
 *   app.post(
 *     '/webhooks/com0',
 *     express.raw({ type: 'application/json' }),
 *     expressWebhookMiddleware({ signingSecret: process.env.COM0_WEBHOOK_SECRET! }),
 *     (req, res) => {
 *       const event = (req as any).com0Event;     // attached by the middleware
 *       res.sendStatus(204);
 *     },
 *   );
 *
 *   // Option B — manual:
 *   app.post('/webhooks/com0', express.raw({ type: 'application/json' }), (req, res) => {
 *     try {
 *       const event = verifyWebhook({
 *         signingSecret: process.env.COM0_WEBHOOK_SECRET!,
 *         signatureHeader: req.headers['x-com0-signature'] as string,
 *         body: req.body,
 *       });
 *       res.sendStatus(204);
 *     } catch (err) {
 *       res.sendStatus(401);
 *     }
 *   });
 */

import { createHmac, timingSafeEqual } from 'node:crypto';

export interface VerifyWebhookOptions {
  /**
   * One signing secret, or several. Pass an array during a key rotation so
   * the verifier accepts payloads signed under either secret.
   */
  signingSecret: string | string[];
  /** Value of the `X-Com0-Signature` header. Format: `t=<unix>,v1=<hex>[ v1=<hex> …]`. */
  signatureHeader: string | undefined;
  /** Raw request body — must be the bytes the server received, not a re-stringified object. */
  body: string | Buffer;
  /** Allowed clock skew. Defaults to 5 minutes. */
  toleranceSeconds?: number;
  /** Test seam — defaults to Date.now(). */
  now?: () => number;
}

export interface WebhookEvent {
  id: string;
  topic: string;
  occurredAt: string;
  data: unknown;
}

export class WebhookVerificationError extends Error {
  override name = 'WebhookVerificationError';
  constructor(
    message: string,
    public readonly reason:
      | 'missing_header'
      | 'malformed_header'
      | 'timestamp_skew'
      | 'signature_mismatch'
      | 'invalid_payload',
  ) {
    super(message);
  }
}

export function verifyWebhook(opts: VerifyWebhookOptions): WebhookEvent {
  if (!opts.signatureHeader) {
    throw new WebhookVerificationError('missing X-Com0-Signature header', 'missing_header');
  }
  const tolerance = (opts.toleranceSeconds ?? 300) * 1000;
  const now = (opts.now ?? Date.now)();

  const { ts, signatures } = parseSignatureHeader(opts.signatureHeader);
  if (!ts || signatures.length === 0) {
    throw new WebhookVerificationError(
      'signature header missing t or v1',
      'malformed_header',
    );
  }
  const tsMs = Number(ts) * 1000;
  if (!Number.isFinite(tsMs)) {
    throw new WebhookVerificationError('signature timestamp not numeric', 'malformed_header');
  }
  if (Math.abs(now - tsMs) > tolerance) {
    throw new WebhookVerificationError(
      'signature timestamp outside tolerance window',
      'timestamp_skew',
    );
  }

  const bodyStr = typeof opts.body === 'string' ? opts.body : opts.body.toString('utf8');
  const signed = `${ts}.${bodyStr}`;
  const secrets = Array.isArray(opts.signingSecret) ? opts.signingSecret : [opts.signingSecret];

  let matched = false;
  outer: for (const secret of secrets) {
    const expected = createHmac('sha256', secret).update(signed).digest('hex');
    const expectedBuf = Buffer.from(expected, 'hex');
    for (const sig of signatures) {
      const sigBuf = Buffer.from(sig, 'hex');
      if (sigBuf.length !== expectedBuf.length) continue;
      if (timingSafeEqual(sigBuf, expectedBuf)) {
        matched = true;
        break outer;
      }
    }
  }
  if (!matched) {
    throw new WebhookVerificationError('signature mismatch', 'signature_mismatch');
  }

  try {
    return JSON.parse(bodyStr) as WebhookEvent;
  } catch {
    throw new WebhookVerificationError('payload is not valid JSON', 'invalid_payload');
  }
}

// ---------- Header parser --------------------------------------------------

function parseSignatureHeader(header: string): { ts: string | null; signatures: string[] } {
  // The Com0 emitter formats headers like
  //
  //   "t=1714745234,v1=<hex>"
  //   "t=1714745234,v1=<hex> v1=<hex>"
  //
  // Spaces separate alternative `v1=` values during rotation; commas
  // separate `t=` from the first `v1=`. We accept both as separators
  // for forward compatibility.
  let ts: string | null = null;
  const signatures: string[] = [];
  for (const tok of header.split(/[,\s]+/)) {
    const [k, v] = tok.split('=', 2);
    if (!k || !v) continue;
    if (k === 't' && !ts) ts = v;
    if (k === 'v1') signatures.push(v);
  }
  return { ts, signatures };
}

// ---------- Express adapter -----------------------------------------------

type IncomingMessageLike = {
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
} & Record<string, unknown>;
type ServerResponseLike = {
  statusCode: number;
  setHeader: (name: string, value: string) => void;
  end: (body?: string) => void;
};
type NextFunction = (err?: unknown) => void;

export interface ExpressWebhookMiddlewareOptions
  extends Omit<VerifyWebhookOptions, 'signatureHeader' | 'body'> {
  /**
   * Property to attach the verified event under. Defaults to `com0Event`.
   * The middleware leaves `req.body` (the raw bytes from express.raw) alone
   * so downstream middleware can re-parse if it wants to.
   */
  attachAs?: string;
  /**
   * Override the failure response. Defaults to 401 with a short JSON body.
   */
  onFailure?: (err: WebhookVerificationError, res: ServerResponseLike) => void;
}

export function expressWebhookMiddleware(opts: ExpressWebhookMiddlewareOptions) {
  const attachAs = opts.attachAs ?? 'com0Event';
  return function (req: IncomingMessageLike, res: ServerResponseLike, next: NextFunction): void {
    const headerVal = req.headers['x-com0-signature'];
    const headerStr = Array.isArray(headerVal) ? headerVal[0] : headerVal;
    try {
      const event = verifyWebhook({
        signingSecret: opts.signingSecret,
        signatureHeader: headerStr,
        body: req.body as string | Buffer,
        toleranceSeconds: opts.toleranceSeconds,
        now: opts.now,
      });
      (req as Record<string, unknown>)[attachAs] = event;
      next();
    } catch (err) {
      const e = err as WebhookVerificationError;
      if (opts.onFailure) {
        opts.onFailure(e, res);
        return;
      }
      res.statusCode = 401;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: 'webhook_verification_failed', reason: e.reason }));
    }
  };
}

// ---------- Idempotency helper --------------------------------------------

/**
 * Webhooks can deliver the same event multiple times under retry. The
 * canonical handler shape de-dupes by `event.id`. This helper returns a
 * `dedupe(event)` function backed by a caller-supplied store (Redis,
 * Postgres `INSERT … ON CONFLICT DO NOTHING`, in-memory Set for tests).
 *
 *   const seen = makeIdempotencyGuard(async (id) => {
 *     const inserted = await db.tryInsertEventId(id);   // returns true on first sight
 *     return inserted;
 *   });
 *   if (!(await seen(event.id))) return res.sendStatus(204);  // duplicate
 *
 * The guard catches store errors and treats them as "first sight" — fail-
 * open is the right default for at-least-once delivery; the alternative
 * silently drops events on a flaky Redis.
 */
export function makeIdempotencyGuard(
  isFirstSight: (eventId: string) => Promise<boolean>,
): (eventId: string) => Promise<boolean> {
  return async (eventId: string) => {
    try {
      return await isFirstSight(eventId);
    } catch {
      return true;
    }
  };
}
