import Link from 'next/link';
import type { ReactNode } from 'react';

const SUB_NAV = [
  { slug: 'general', label: 'General' },
  { slug: 'appearance', label: 'Appearance' },
  { slug: 'api-keys', label: 'API keys' },
  { slug: 'sso', label: 'SSO' },
  { slug: 'rate-limits', label: 'Rate limits' },
];

export default async function SettingsLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: Promise<{ tenant: string; project: string }>;
}) {
  const { tenant, project } = await params;
  const base = `/${tenant}/${project}/settings`;
  return (
    <div className="grid grid-cols-[200px_1fr] gap-8 max-w-5xl">
      <nav className="space-y-1 text-sm sticky top-6 self-start">
        {SUB_NAV.map((s) => (
          <Link
            key={s.slug}
            href={`${base}/${s.slug}`}
            className="block rounded-md px-3 py-1.5 hover:bg-(--color-bg-muted)"
          >
            {s.label}
          </Link>
        ))}
      </nav>
      <div>{children}</div>
    </div>
  );
}
