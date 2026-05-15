export const metadata = { title: 'Webhooks' };

export default function WebhooksReferencePage() {
  return (
    <>
      <h1>Webhooks</h1>
      <p>
        Webhooks push events to your endpoint as they happen — message delivery receipts,
        inbound replies, agent run completions, billing alerts. We retry with exponential
        backoff for 24 hours; persistent failures dead-letter to the DLQ where you can
        inspect + replay.
      </p>

      <h2>Topics</h2>
      <ul>
        <li>
          <code>message.delivered</code>, <code>.read</code>, <code>.failed</code>,{' '}
          <code>.bounced</code>, <code>.complaint</code>
        </li>
        <li>
          <code>message.inbound</code> — replies / inbound messages on any channel
        </li>
        <li>
          <code>conversation.assigned</code> — routing rule fired
        </li>
        <li>
          <code>agent.run.completed</code>, <code>.errored</code>
        </li>
        <li>
          <code>billing.budget_threshold</code>, <code>.invoice_paid</code>
        </li>
      </ul>

      <h2>Signature verification</h2>
      <p>
        Every delivery carries an <code>X-Com0-Signature</code> header:
      </p>
      <pre>
        <code>{`X-Com0-Signature: t=1714745234,v1=5d8e…`}</code>
      </pre>
      <p>
        Verify by computing <code>HMAC-SHA256(secret, "<t>.<rawBody>")</code> and constant-time
        comparing to the <code>v1=</code> value. During a rotation, multiple <code>v1=</code>{' '}
        entries appear separated by spaces — verify against{' '}
        <strong>any active secret</strong>.
      </p>

      <h3>Node.js</h3>
      <pre>
        <code>{`import { createHmac, timingSafeEqual } from 'node:crypto';

function verify(rawBody: string, header: string, secrets: string[]): boolean {
  const m = /t=(\\d+),(.+)/.exec(header);
  if (!m) return false;
  const [, t, rest] = m;
  const sigs = rest.split(' ').filter((s) => s.startsWith('v1='));
  return secrets.some((s) => {
    const expected = createHmac('sha256', s).update(\`\${t}.\${rawBody}\`).digest('hex');
    return sigs.some((sig) => {
      const got = sig.slice(3);
      if (got.length !== expected.length) return false;
      return timingSafeEqual(Buffer.from(got, 'hex'), Buffer.from(expected, 'hex'));
    });
  });
}`}</code>
      </pre>

      <h3>Python</h3>
      <pre>
        <code>{`import hmac
import hashlib

def verify(raw_body: bytes, header: str, secrets: list[str]) -> bool:
    parts = dict(p.split("=", 1) for p in header.split(",") if "=" in p)
    timestamp = parts.get("t")
    sigs = [s[3:] for s in header.split(" ") if s.startswith("v1=")]
    if not timestamp or not sigs:
        return False
    msg = f"{timestamp}.{raw_body.decode()}".encode()
    for secret in secrets:
        expected = hmac.new(secret.encode(), msg, hashlib.sha256).hexdigest()
        if any(hmac.compare_digest(expected, s) for s in sigs):
            return True
    return False`}</code>
      </pre>

      <h2>Replay protection</h2>
      <p>
        The signature includes a Unix timestamp. Reject any delivery whose <code>t</code> is more
        than five minutes off your clock to defeat replay attacks. We've seen tenants forget
        this; we now log a warning in the dashboard when verification succeeds but{' '}
        <code>t</code> drift is large.
      </p>

      <h2>Retries + DLQ</h2>
      <p>
        Default retry policy: 8 attempts, exponential backoff with full jitter, capped at 24h
        between attempts. After the final failure the delivery moves to the project's webhook
        DLQ. The dashboard (<strong>Webhooks → Failed</strong>) lets you replay individual rows
        or batch-replay a topic.
      </p>

      <h2>Local development</h2>
      <p>
        Use the <code>com0</code> CLI to forward production webhooks to your laptop while you
        develop:
      </p>
      <pre>
        <code>com0 forward --url http://localhost:3000/webhooks/com0</code>
      </pre>
      <p>
        Forwarding writes a temp tunnel, registers a sandbox webhook against it, and unregisters
        on Ctrl-C.
      </p>
    </>
  );
}
