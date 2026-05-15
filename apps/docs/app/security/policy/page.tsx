export const metadata = { title: 'Security disclosure policy' };

export default function SecurityPolicyPage() {
  return (
    <>
      <h1>Security disclosure policy</h1>
      <p>
        Found something? We'd rather hear from you than read about it on Twitter. Report at{' '}
        <a href="mailto:security@com0.dev">security@com0.dev</a> or via our{' '}
        <a href="https://hackerone.com/com0">HackerOne program</a>.
      </p>

      <h2>Safe harbor</h2>
      <p>
        Good-faith research that follows this policy is authorized. We won't pursue legal action,
        won't notify law enforcement, and won't suspend the account you used for testing — as
        long as you:
      </p>
      <ul>
        <li>Test only against accounts you own (or that authorize you).</li>
        <li>Stop and report as soon as you confirm a vulnerability.</li>
        <li>Don't access, modify, or delete data that isn't yours.</li>
        <li>Don't use the issue to send live messages to third parties.</li>
        <li>Don't publish details before we've coordinated a fix and 90 days have passed.</li>
      </ul>

      <h2>Response SLA</h2>
      <ul>
        <li>
          <strong>First response:</strong> 4 business hours
        </li>
        <li>
          <strong>Triage decision:</strong> 2 business days
        </li>
        <li>
          <strong>Fix timeline:</strong> Critical &lt; 7 days, High &lt; 30 days, Medium &lt; 90
          days
        </li>
        <li>
          <strong>Public disclosure:</strong> after fix + 30 day cooling-off, with credit if you
          want it
        </li>
      </ul>

      <h2>Bounties</h2>
      <p>
        Paid via HackerOne against the severity scale below. We adjust upward when impact
        warrants — there's no cap on critical reports.
      </p>
      <table>
        <thead>
          <tr>
            <th>Severity</th>
            <th>Bounty range (USD)</th>
            <th>Examples</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>Critical</td>
            <td>$5,000 – $25,000</td>
            <td>RCE on production, auth bypass, cross-tenant data access</td>
          </tr>
          <tr>
            <td>High</td>
            <td>$1,500 – $5,000</td>
            <td>SSRF with cloud-metadata access, stored XSS in dashboard, IDOR</td>
          </tr>
          <tr>
            <td>Medium</td>
            <td>$500 – $1,500</td>
            <td>CSRF on state-changing endpoints, weak signature verification</td>
          </tr>
          <tr>
            <td>Low</td>
            <td>$100 – $500</td>
            <td>Information disclosure with no direct impact</td>
          </tr>
        </tbody>
      </table>

      <h2>Out of scope</h2>
      <ul>
        <li>Volumetric DoS / DDoS</li>
        <li>Self-XSS</li>
        <li>Reports relying on outdated browser versions</li>
        <li>Best-practice configuration findings without proof of impact (e.g., "missing security header")</li>
        <li>Anything you'd find in a 10-second nmap that we already mitigate at the gateway</li>
      </ul>

      <h2>Hall of fame</h2>
      <p>
        Researchers who report valid issues get listed at{' '}
        <a href="https://com0.dev/security/hall-of-fame">com0.dev/security/hall-of-fame</a>{' '}
        (with your consent). We send a hand-written thank-you for every Critical report.
      </p>
    </>
  );
}
