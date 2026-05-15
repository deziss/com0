export const metadata = { title: 'Quickstart' };

export default function QuickstartPage() {
  return (
    <>
      <h1>Quickstart</h1>
      <p>From zero to delivered SMS in under five minutes.</p>

      <h2>1. Create a tenant + project</h2>
      <p>
        Sign up at <a href="https://app.com0.dev/signup">app.com0.dev</a> (or run the
        self-hosted dashboard locally on port 3001). Create a tenant, then a project — a project
        is the unit you'll send under, with its own API keys, sender numbers, and rate limits.
      </p>

      <h2>2. Mint an API key</h2>
      <p>
        From your project's <strong>Settings → API keys</strong> page, create a new key. The
        plaintext is shown <em>once</em> — copy it now, store it securely. Keys are
        Argon2id-hashed at rest; even our admins can't recover them.
      </p>

      <h2>3. Add a sender</h2>
      <p>
        Under <strong>Channels & senders</strong>, register the phone number, email domain, or
        WhatsApp business number you'll send <em>from</em>. Some senders (email domains) have a
        verification step — we generate the DNS records you need to add.
      </p>

      <h2>4. Send your first message</h2>
      <p>Pick your stack:</p>

      <h3>Node.js</h3>
      <pre>
        <code>{`import Com0 from '@com0/sdk';

const client = new Com0({ apiKey: process.env.COM0_API_KEY });

const msg = await client.messages.send({
  channel: 'SMS',
  to: '+15555550123',
  body: { text: 'Hello from Com0' },
  idempotencyKey: 'first-send-' + Date.now(),
});

console.log(msg.id, msg.status); // → "msg_xxx", "QUEUED"`}</code>
      </pre>

      <h3>Python</h3>
      <pre>
        <code>{`from com0 import Com0

client = Com0(api_key=os.environ["COM0_API_KEY"])

msg = client.messages.send(
    channel="SMS",
    to="+15555550123",
    body={"text": "Hello from Com0"},
)
print(msg.id, msg.status)`}</code>
      </pre>

      <h3>Go</h3>
      <pre>
        <code>{`cli, _ := com0.New(com0.WithAPIKey(os.Getenv("COM0_API_KEY")))

msg, err := cli.Messages.Send(ctx, &com0.SendMessageInput{
    Channel: com0.ChannelSMS,
    To:      "+15555550123",
    Body:    map[string]any{"text": "Hello from Com0"},
})`}</code>
      </pre>

      <h3>cURL</h3>
      <pre>
        <code>{`curl -X POST https://api.com0.dev/v1/messages \\
  -H "Authorization: Bearer $COM0_API_KEY" \\
  -H "Content-Type: application/json" \\
  -H "Idempotency-Key: first-send-$(date +%s)" \\
  -d '{
    "channel": "SMS",
    "to": "+15555550123",
    "body": {"text": "Hello from Com0"}
  }'`}</code>
      </pre>

      <h2>5. Receive a delivery webhook</h2>
      <p>
        Set up a webhook in <strong>Observability → Webhooks</strong>. Subscribe to{' '}
        <code>message.delivered</code> and <code>message.failed</code>. Verify every payload with
        the SDK's <code>verifyWebhook</code> helper:
      </p>
      <pre>
        <code>{`import { verifyWebhook } from '@com0/sdk/webhooks';

app.post('/webhooks/com0', express.raw({ type: 'application/json' }), (req, res) => {
  try {
    const event = verifyWebhook({
      signingSecret: process.env.COM0_WEBHOOK_SECRET,
      signatureHeader: req.headers['x-com0-signature'],
      body: req.body,
    });
    // event.topic, event.data
    res.sendStatus(204);
  } catch {
    res.sendStatus(401);
  }
});`}</code>
      </pre>

      <h2>What's next</h2>
      <ul>
        <li>Build an <a href="/reference/agents">AI agent</a> that auto-replies to SMS or WhatsApp.</li>
        <li>Embed the <a href="/sdks/web">chat widget</a> in your product.</li>
        <li>Wire up a <a href="/concepts/architecture">workflow</a> for transactional sends.</li>
      </ul>
    </>
  );
}
