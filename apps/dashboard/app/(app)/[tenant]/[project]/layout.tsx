import Link from 'next/link';
import type { ReactNode } from 'react';
import { AuthGuard } from '@/components/auth/auth-guard';
import { Topbar } from '@/components/layout/topbar';

interface Props {
  children: ReactNode;
  params: Promise<{ tenant: string; project: string }>;
}

interface NavItem {
  slug: string;
  label: string;
}

interface NavGroup {
  label: string | null;
  items: NavItem[];
}

// Sidebar grouped by what the user is trying to *do*, not by entity model.
// "Send" is the hot path for an operator; "Audience" is what they target;
// "AI" is the agentic layer on top; "Observability" is what you watch
// after; "Admin" is everything that's set up once and rarely touched.
const NAV: NavGroup[] = [
  {
    label: null,
    items: [{ slug: 'overview', label: 'Overview' }],
  },
  {
    label: 'Send',
    items: [
      { slug: 'compose', label: 'Compose' },
      { slug: 'messages', label: 'Messages' },
      { slug: 'conversations', label: 'Conversations' },
      { slug: 'templates', label: 'Templates' },
      { slug: 'workflows', label: 'Workflows' },
    ],
  },
  {
    label: 'Audience',
    items: [
      { slug: 'contacts', label: 'Contacts' },
      { slug: 'suppression', label: 'Suppression list' },
    ],
  },
  {
    label: 'Channels',
    items: [{ slug: 'channels', label: 'Channels & senders' }],
  },
  {
    label: 'AI',
    items: [
      { slug: 'agents', label: 'Agents' },
      { slug: 'knowledge', label: 'Knowledge bases' },
      { slug: 'tools', label: 'Agent tools' },
    ],
  },
  {
    label: 'Observability',
    items: [
      { slug: 'analytics', label: 'Analytics' },
      { slug: 'logs', label: 'Logs' },
      { slug: 'webhooks', label: 'Webhooks' },
      { slug: 'audit', label: 'Audit log' },
    ],
  },
  {
    label: 'Admin',
    items: [
      { slug: 'team', label: 'Team' },
      { slug: 'billing', label: 'Billing' },
      { slug: 'settings', label: 'Settings' },
    ],
  },
];

export default async function ProjectLayout({ children, params }: Props) {
  const { tenant, project } = await params;
  const base = `/${tenant}/${project}`;
  return (
    <AuthGuard>
      <div className="grid grid-cols-[260px_1fr] min-h-screen">
        <aside className="border-r border-(--color-border) bg-(--color-bg-elevated) p-4 sticky top-0 h-screen overflow-y-auto">
          <div className="px-2 py-3 mb-4">
            <p className="text-xs uppercase tracking-wider text-(--color-fg-muted)">Project</p>
            <p className="text-base font-semibold">{project}</p>
            <p className="text-xs text-(--color-fg-muted)">in {tenant}</p>
          </div>
          <nav className="space-y-4 text-sm">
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
                      key={item.slug}
                      href={`${base}/${item.slug}`}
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
        <div className="flex min-h-screen flex-col overflow-hidden">
          <Topbar tenant={tenant} project={project} />
          <main className="flex-1 p-6 overflow-x-hidden">{children}</main>
        </div>
      </div>
    </AuthGuard>
  );
}
