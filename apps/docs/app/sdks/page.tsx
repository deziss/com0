import Link from 'next/link';

export const metadata = { title: 'SDKs' };

const SDKS = [
  {
    href: '/sdks/node',
    name: 'Node.js',
    install: 'npm install @com0/sdk',
    desc: 'Hand-written. Retries with jitter, idempotency, webhook verifier, SSE for agent runs.',
  },
  {
    href: '/sdks/python',
    name: 'Python',
    install: 'pip install com0',
    desc: 'Sync + async clients. Pydantic models, async iterators for streaming.',
  },
  {
    href: '/sdks/go',
    name: 'Go',
    install: 'go get github.com/com0/com0-go',
    desc: 'Typed client + structured errors. Webhook verifier in the com0/webhooks subpackage.',
  },
  {
    href: '/sdks/web',
    name: 'Web',
    install: 'pnpm add @com0/web',
    desc: 'Embeddable chat widget (drop-in or programmatic) + in-app messaging client.',
  },
  {
    href: '/sdks/generated',
    name: 'Java, .NET, PHP, Ruby',
    install: '— see SDK page',
    desc: 'Generated from the OpenAPI 3.1 spec. Idiomatic enough for production.',
  },
];

export default function SdksPage() {
  return (
    <>
      <h1>SDKs</h1>
      <p>
        Three SDKs are hand-tuned with retry logic, idempotency-key plumbing, and streaming
        helpers. The rest are generated from the OpenAPI spec and refreshed on every release.
      </p>
      <ul style={{ listStyle: 'none', padding: 0 }}>
        {SDKS.map((s) => (
          <li
            key={s.href}
            style={{
              border: '1px solid var(--color-border)',
              borderRadius: 8,
              padding: '14px 16px',
              marginBottom: 10,
            }}
          >
            <Link href={s.href} style={{ textDecoration: 'none' }}>
              <h3 style={{ margin: 0 }}>{s.name}</h3>
            </Link>
            <p style={{ margin: '4px 0', color: 'var(--color-fg-muted)' }}>{s.desc}</p>
            <code>{s.install}</code>
          </li>
        ))}
      </ul>
    </>
  );
}
