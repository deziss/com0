import type { Metadata } from 'next';
import Link from 'next/link';
import './globals.css';

export const metadata: Metadata = {
  title: { default: 'Com0 docs', template: '%s · Com0 docs' },
  description: 'Documentation for Com0 — universal enterprise communication platform.',
};

const NAV = [
  {
    label: null,
    items: [
      { href: '/', label: 'Introduction' },
      { href: '/quickstart', label: 'Quickstart' },
      { href: '/authentication', label: 'Authentication' },
    ],
  },
  {
    label: 'SDKs',
    items: [
      { href: '/sdks/node', label: 'Node.js' },
      { href: '/sdks/python', label: 'Python' },
      { href: '/sdks/go', label: 'Go' },
      { href: '/sdks/web', label: 'Web (chat widget)' },
    ],
  },
  {
    label: 'Reference',
    items: [
      { href: '/reference/messages', label: 'Messages' },
      { href: '/reference/contacts', label: 'Contacts' },
      { href: '/reference/agents', label: 'Agents' },
      { href: '/reference/webhooks', label: 'Webhooks' },
      { href: '/reference/explorer', label: 'API explorer' },
      { href: '/reference/openapi', label: 'OpenAPI spec' },
    ],
  },
  {
    label: 'Concepts',
    items: [
      { href: '/concepts/architecture', label: 'Architecture' },
      { href: '/concepts/security', label: 'Security' },
      { href: '/concepts/billing', label: 'Billing model' },
    ],
  },
  {
    label: 'Security',
    items: [
      { href: '/security', label: 'Overview' },
      { href: '/security/policy', label: 'Disclosure policy' },
      { href: '/security/acknowledgments', label: 'Acknowledgments' },
    ],
  },
];

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <div className="grid grid-cols-[260px_1fr] min-h-screen">
          <aside className="border-r border-(--color-border) bg-(--color-bg-elevated) p-4 sticky top-0 h-screen overflow-y-auto">
            <Link href="/" className="block px-3 py-3 text-base font-semibold">
              Com0 docs
            </Link>
            <nav className="space-y-4 text-sm mt-2">
              {NAV.map((group, gi) => (
                <div key={gi}>
                  {group.label ? (
                    <p className="px-3 mb-1 text-[10px] uppercase tracking-wider text-(--color-fg-muted)/60 font-medium">
                      {group.label}
                    </p>
                  ) : null}
                  <div className="space-y-0.5">
                    {group.items.map((item) => (
                      <Link
                        key={item.href}
                        href={item.href}
                        className="block rounded-md px-3 py-1.5 hover:bg-(--color-bg-muted)"
                      >
                        {item.label}
                      </Link>
                    ))}
                  </div>
                </div>
              ))}
            </nav>
          </aside>
          <main className="p-12 max-w-3xl prose">{children}</main>
        </div>
      </body>
    </html>
  );
}
