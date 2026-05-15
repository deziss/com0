// Hall of fame for responsible-disclosure researchers. Operators of
// the platform append entries by sending a PR against this file —
// keeping the list in code (not a CMS) means a reviewer signs off on
// every edit and the git history is the audit trail.

export const metadata = { title: 'Security acknowledgments' };

interface Researcher {
  handle: string;
  displayName: string | null;
  href: string | null;
  // ISO date the report landed.
  reportedAt: string;
  // Tier of the find — drives the table sort.
  severity: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';
  summary: string;
}

// Add new entries here. Keep the array sorted newest-first.
const RESEARCHERS: Researcher[] = [
  // Real entries land here as PRs from the security team after triage.
  // Example shape:
  //
  // {
  //   handle: 'aria-h',
  //   displayName: 'Aria Hayashi',
  //   href: 'https://hackerone.com/aria-h',
  //   reportedAt: '2026-04-12',
  //   severity: 'HIGH',
  //   summary: 'IDOR on /v1/messages/:id allowed cross-tenant reads on the sandbox tier.',
  // },
];

const SEVERITY_TONE: Record<Researcher['severity'], string> = {
  CRITICAL: 'background: #fee2e2; color: #991b1b',
  HIGH: 'background: #fef3c7',
  MEDIUM: 'background: #e0f2fe',
  LOW: 'background: #f3f4f6',
};

export default function AcknowledgmentsPage() {
  return (
    <>
      <h1>Acknowledgments</h1>
      <p>
        These researchers have made Com0 safer. We list everyone who reports a valid issue
        and consents to be named. Anonymous credit is fine too — just say so in your
        report and we'll respect it.
      </p>

      {RESEARCHERS.length === 0 ? (
        <p>
          <em>The list is fresh — be the first.</em> See the{' '}
          <a href="/security/policy">disclosure policy</a> for scope + bounty rates.
        </p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Researcher</th>
              <th>Severity</th>
              <th>Summary</th>
              <th>Reported</th>
            </tr>
          </thead>
          <tbody>
            {RESEARCHERS.map((r) => (
              <tr key={`${r.handle}-${r.reportedAt}`}>
                <td>
                  {r.href ? (
                    <a href={r.href} target="_blank" rel="noreferrer">
                      {r.displayName ?? r.handle}
                    </a>
                  ) : (
                    (r.displayName ?? r.handle)
                  )}
                </td>
                <td>
                  <span style={{ padding: '2px 8px', borderRadius: 9999, fontSize: 11, ...parseStyle(SEVERITY_TONE[r.severity]) }}>
                    {r.severity}
                  </span>
                </td>
                <td>{r.summary}</td>
                <td><time dateTime={r.reportedAt}>{r.reportedAt}</time></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <h2>Want on the list?</h2>
      <p>
        Send a valid report through{' '}
        <a href="https://hackerone.com/com0">HackerOne</a> or to{' '}
        <a href="mailto:security@com0.dev">security@com0.dev</a>. After we ship the fix
        we'll ask whether you want public credit + how you'd like to be named.
      </p>
    </>
  );
}

function parseStyle(s: string): React.CSSProperties {
  const out: Record<string, string> = {};
  for (const pair of s.split(';')) {
    const [k, v] = pair.split(':').map((x) => x.trim());
    if (k && v) out[k.replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = v;
  }
  return out as React.CSSProperties;
}
