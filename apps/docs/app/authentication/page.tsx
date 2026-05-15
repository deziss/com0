export const metadata = { title: 'Authentication' };

export default function AuthenticationPage() {
  return (
    <>
      <h1>Authentication</h1>
      <p>
        Every Com0 API call is authenticated. Two credential types serve two contexts:
      </p>

      <ul>
        <li>
          <strong>API keys</strong> — for server-to-server calls from your backend. Project-scoped,
          long-lived, can be rotated without downtime.
        </li>
        <li>
          <strong>JWT tokens</strong> — for the dashboard and on-behalf-of-user flows. Short-lived
          (15 minutes), refreshed via httpOnly cookie.
        </li>
      </ul>

      <h2>API keys</h2>
      <p>
        Create a key under <strong>Settings → API keys</strong>. The full secret is shown exactly
        once at creation — copy it then. We store an Argon2id hash; even an Anthropic admin can't
        recover the original.
      </p>
      <pre>
        <code>{`# Authorization header for every request:
Authorization: Bearer pub_live_aBcD1234...
`}</code>
      </pre>

      <p>
        Keys come in three environments:
      </p>
      <ul>
        <li>
          <code>pub_live_…</code> — production traffic; bills against your subscription.
        </li>
        <li>
          <code>pub_test_…</code> — sandbox; messages aren't actually delivered, but webhook
          fixtures fire so you can wire end-to-end without spend.
        </li>
        <li>
          <code>pub_dev_…</code> — for local self-host installs; treat the same as test.
        </li>
      </ul>

      <h2>Rotating an API key</h2>
      <p>
        Click <strong>Rotate</strong> on a key row. The old secret keeps working for{' '}
        <code>overlapSeconds</code> (default 24 h) so your fleet can pick up the new one without a
        moment of 401s. After the overlap, the old key is automatically revoked.
      </p>

      <h2>IP allowlists</h2>
      <p>
        Per-key allowlists are CIDR-matched at the gateway before the request even reaches the
        control plane. Use them for prod keys; leave dev keys open. Lockouts past the allowlist
        return <code>403 ip_not_allowed</code> so they're easy to debug.
      </p>

      <h2>JWT (dashboard sessions)</h2>
      <p>
        Sign in via SSO or password to mint a JWT. The token rides in an httpOnly cookie with{' '}
        <code>SameSite=Strict</code>. We never expose the JWT to JavaScript — that's a
        deliberate XSS hardening choice.
      </p>

      <p>
        For server-side rendering of dashboard-class pages from your own app, use the{' '}
        <code>POST /v1/auth/exchange</code> flow: trade an API key for a short-lived JWT scoped
        to a single tenant. Useful for embedded analytics.
      </p>

      <h2>HMAC signatures (inbound webhooks)</h2>
      <p>
        Webhook deliveries carry an <code>X-Com0-Signature</code> header in the same shape as
        Stripe's:
      </p>
      <pre>
        <code>{`X-Com0-Signature: t=1714745234,v1=<hex_hmac_sha256("<t>.<body>", secret)>`}</code>
      </pre>
      <p>
        During a key rotation you may receive multiple <code>v1=</code> entries separated by
        spaces — verify against any of your active secrets.
      </p>
    </>
  );
}
