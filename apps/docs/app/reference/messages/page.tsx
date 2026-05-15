export const metadata = { title: 'Messages API' };

export default function MessagesReferencePage() {
  return (
    <>
      <h1>Messages</h1>
      <p>
        The messages endpoint is the workhorse of Com0. Every channel — email, SMS, WhatsApp,
        push, voice, RCS — sends through the same shape, with channel-specific fields nested
        under the request body.
      </p>

      <h2>Send a message</h2>
      <pre>
        <code>{`POST /v1/tenants/{tenantId}/projects/{projectId}/messages
Authorization: Bearer pub_live_…
Idempotency-Key: 0190f3b3-7c14-7d5c-94e7-c17e8c93b7d3

{
  "channel": "SMS",
  "to": "+15555550123",
  "from": "+15555550100",
  "text": "Your code is 123456."
}
`}</code>
      </pre>

      <p>Returns:</p>
      <pre>
        <code>{`{
  "id": "msg_01HQ7ZWFGN3KV2X5C0P9YBS6KN",
  "status": "QUEUED",
  "channel": "SMS",
  "createdAt": "2026-05-04T17:23:18.402Z"
}
`}</code>
      </pre>

      <h2>Idempotency</h2>
      <p>
        Send <code>Idempotency-Key</code> on every request you can't safely retry. We cache the
        first response for 24 hours under that key; replays return the cached response without
        re-sending.
      </p>

      <h2>Channel-specific fields</h2>
      <h3>Email</h3>
      <pre>
        <code>{`{
  "channel": "EMAIL",
  "to": "alex@example.com",
  "from": "no-reply@your-domain.com",
  "subject": "Welcome aboard",
  "html": "<p>Hi Alex…</p>",
  "text": "Hi Alex…",
  "attachments": [{ "filename": "receipt.pdf", "url": "https://…" }]
}
`}</code>
      </pre>

      <h3>SMS</h3>
      <pre>
        <code>{`{
  "channel": "SMS",
  "to": "+15555550123",
  "text": "We received your order. Track at …",
  "media": ["https://your-cdn/qr.png"]   // MMS — optional
}
`}</code>
      </pre>

      <h3>WhatsApp</h3>
      <pre>
        <code>{`{
  "channel": "WHATSAPP",
  "to": "+15555550123",
  "template": {
    "name": "order_shipped",
    "language": "en_US",
    "components": [
      { "type": "body", "parameters": [{ "type": "text", "text": "AC-1042" }] }
    ]
  }
}
`}</code>
      </pre>

      <h3>Push</h3>
      <pre>
        <code>{`{
  "channel": "PUSH",
  "to": "<fcm-or-apns-token>",
  "title": "New message",
  "body": "Aria sent you a photo.",
  "data": { "conversationId": "cnv_…" }
}
`}</code>
      </pre>

      <h2>Status lifecycle</h2>
      <p>
        <code>QUEUED → DISPATCHING → SENT_TO_PROVIDER → DELIVERED → READ</code> on the happy
        path. Delivery, read, and click events arrive as webhooks; the latest known status is
        also queryable via <code>GET /messages/{`{id}`}</code>.
      </p>

      <h2>Errors</h2>
      <p>Every error response carries a stable <code>code</code> + a human-readable <code>message</code>:</p>
      <ul>
        <li>
          <code>provider_unavailable</code> — every routing candidate failed; will retry.
        </li>
        <li>
          <code>recipient_suppressed</code> — recipient is on the suppression list. Refuse to send.
        </li>
        <li>
          <code>no_provider</code> — channel has no provider configured. Wire one under{' '}
          <strong>Channels</strong>.
        </li>
        <li>
          <code>invalid_template</code> — referenced template not found / not approved (WhatsApp).
        </li>
      </ul>
    </>
  );
}
