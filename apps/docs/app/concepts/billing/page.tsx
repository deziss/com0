export const metadata = { title: 'Billing model' };

export default function BillingPage() {
  return (
    <>
      <h1>Billing model</h1>
      <p>
        Two pricing surfaces that compose: a <strong>plan fee</strong> (monthly subscription)
        and <strong>usage</strong> (per-message, per-minute, per-AI-token).
      </p>

      <h2>Plans</h2>
      <p>
        Free, Starter, Growth, Business, Enterprise. Each plan includes a quota across
        channels. Once you exceed the quota, the same per-unit pricing applies — there's no
        cliff. Plan switches prorate against the unused portion of your current period.
      </p>

      <h2>Usage units</h2>
      <ul>
        <li>SMS: per <em>segment</em>. Long messages cost N segments.</li>
        <li>Email: per message.</li>
        <li>WhatsApp: per Meta-billable conversation (utility / auth / marketing tiers differ).</li>
        <li>Voice: per minute, rounded up.</li>
        <li>Push: per message.</li>
        <li>AI agent runs: per token (input + output, separately metered).</li>
        <li>Webhook deliveries: free; we charge for inbound only when you exceed the quota.</li>
      </ul>

      <h2>Provider pass-through (Business+)</h2>
      <p>
        Tenants on Business and Enterprise can opt into <em>pass-through</em> pricing — Com0
        bills the wholesale carrier rate, plus a flat monthly platform fee. For high-volume
        senders this is dramatically cheaper than retail; for low-volume it costs more
        because the platform fee dominates. The dashboard's cost calculator shows your
        crossover point.
      </p>

      <h2>Budgets + alerts</h2>
      <p>
        Per-project budgets with two thresholds:
      </p>
      <ul>
        <li>
          <strong>Soft</strong> — fires a webhook + email at the percent threshold. Sending
          continues.
        </li>
        <li>
          <strong>Hard</strong> — sending stops at the threshold. The dispatcher returns{' '}
          <code>budget_exhausted</code> until the next period rolls or the budget is bumped.
        </li>
      </ul>

      <h2>Invoicing</h2>
      <p>
        SaaS: Stripe (global) or Razorpay (India). Daily usage-record aggregation flushes to
        Stripe metered usage. Invoices are issued at period end with a PDF attached.
      </p>
      <p>
        Self-host: usage flows to your own Stripe / billing system via the Streaming API
        (topic: <code>billing</code>). We don't run your billing for you in self-host mode.
      </p>

      <h2>Tax</h2>
      <p>
        Stripe Tax handles US sales tax + EU VAT + UK VAT + AU GST. India tenants are billed
        through Razorpay with GST applied. Pass-through carrier fees are not tax-resold — they
        flow at the provider's invoice price.
      </p>
    </>
  );
}
