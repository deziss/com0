export const metadata = { title: 'Security' };

export default function SecurityIndexPage() {
  return (
    <>
      <h1>Security</h1>
      <p>
        Com0 takes security as seriously as a payments platform. Production data is
        envelope-encrypted under per-tenant DEKs, every write is audit-logged, and we run
        a public bug bounty.
      </p>

      <h2>Quick links</h2>
      <ul>
        <li>
          <a href="/.well-known/security.txt">/.well-known/security.txt</a> — RFC 9116
          contact + scope
        </li>
        <li>
          <a href="/security/policy">Disclosure policy</a> — safe harbor, SLA, bounty table
        </li>
        <li>
          <a href="/security/acknowledgments">Acknowledgments</a> — researchers who've made
          us safer
        </li>
        <li>
          <a href="/concepts/security">Security concepts</a> — encryption, identity,
          incident response
        </li>
        <li>
          <a href="https://hackerone.com/com0">HackerOne program</a> — preferred report
          channel
        </li>
      </ul>

      <h2>Already an enterprise customer?</h2>
      <p>
        Detailed control inventory (mapped to NIST 800-53 + ISO 27001) lives in our SOC 2
        Type II report. Request access from your account team or via the in-app{' '}
        <strong>Compliance vault</strong>.
      </p>
    </>
  );
}
