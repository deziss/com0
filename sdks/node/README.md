# @com0/sdk

Official Node.js SDK for [Com0](https://com0.dev) — universal enterprise communication platform.

```bash
npm install @com0/sdk
```

## Quick start

```ts
import Com0 from '@com0/sdk';

const com0 = new Com0({ apiKey: process.env.COM0_API_KEY });

const message = await com0.messages.send({
  channel: 'SMS',
  to: '+15555550123',
  body: { text: 'Your verification code is 421930.' },
  idempotencyKey: 'verify-user-42-1735689600',
});

console.log(message.id, message.status);
```

## Features

- One typed client for every channel: email, SMS, WhatsApp, voice, push, chat, social DMs
- Automatic retries with exponential backoff + jitter
- Idempotency keys (top-level option or per-message)
- Webhook signature verification (HMAC-SHA256, replay-protected) — `import { verifyWebhook } from '@com0/sdk/webhooks'`
- AI agent invocation + run streaming via Server-Sent Events
- Works in Node 20+, Bun, Deno (with `--allow-net`), and edge runtimes

## Webhooks

```ts
import express from 'express';
import { verifyWebhook } from '@com0/sdk/webhooks';

const app = express();
app.post('/webhooks/com0', express.raw({ type: 'application/json' }), (req, res) => {
  try {
    const event = verifyWebhook({
      signingSecret: process.env.COM0_WEBHOOK_SECRET!,
      signatureHeader: req.headers['x-com0-signature'] as string,
      body: req.body,
    });
    // handle event.topic + event.data
    res.sendStatus(204);
  } catch {
    res.sendStatus(401);
  }
});
```

## License

MIT
