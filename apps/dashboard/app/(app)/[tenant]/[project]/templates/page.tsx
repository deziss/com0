'use client';

import { use, useState } from 'react';
import { gql, useQuery } from '@apollo/client';
import Link from 'next/link';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { TemplateGalleryModal } from '@/components/templates/gallery-modal';
import { PROJECT_BY_SLUG } from '@/lib/gql/queries';
import { cn } from '@/lib/utils';

const TEMPLATES = gql`
  query Templates($projectId: String!) {
    templates(projectId: $projectId) {
      id
      slug
      name
      description
      status
      category
      tags
      activeVersionId
      updatedAt
      versions {
        id
        version
        engine
        aiGenerated
        createdAt
      }
    }
  }
`;

interface TemplateRow {
  id: string;
  slug: string;
  name: string;
  description?: string | null;
  status: string;
  category?: string | null;
  tags: string[];
  activeVersionId?: string | null;
  updatedAt: string;
  versions: Array<{
    id: string;
    version: number;
    engine?: string | null;
    aiGenerated: boolean;
    createdAt: string;
  }>;
}

export default function TemplatesPage({
  params,
}: {
  params: Promise<{ tenant: string; project: string }>;
}) {
  const { tenant, project } = use(params);
  const [search, setSearch] = useState('');
  const [showGallery, setShowGallery] = useState(false);

  const { data: projectData } = useQuery<{ project: { id: string } | null }>(PROJECT_BY_SLUG, {
    variables: { tenantId: tenant, slug: project },
  });
  const projectId = projectData?.project?.id;

  const { data, loading } = useQuery<{ templates: TemplateRow[] }>(TEMPLATES, {
    variables: { projectId },
    skip: !projectId,
  });

  const filtered = (data?.templates ?? []).filter((t) =>
    search ? `${t.name} ${t.slug} ${t.description ?? ''}`.toLowerCase().includes(search.toLowerCase()) : true,
  );

  return (
    <div className="space-y-5">
      <header className="flex items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Templates</h1>
          <p className="text-sm text-(--color-fg-muted)">
            Versioned, multi-channel templates rendered server-side at send.
          </p>
        </div>
        <div className="flex gap-2">
          <Input
            className="max-w-sm"
            placeholder="Search by name or slug…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <Button onClick={() => setShowGallery(true)}>New template</Button>
        </div>
      </header>

      <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated)">
        {loading ? (
          <p className="px-5 py-6 text-sm text-(--color-fg-muted)">Loading…</p>
        ) : filtered.length === 0 ? (
          <p className="px-5 py-6 text-sm text-(--color-fg-muted)">
            {search ? 'No templates match.' : 'No templates yet. Create one with the API or via the editor (coming soon).'}
          </p>
        ) : (
          <div className="divide-y divide-(--color-border)">
            {filtered.map((t) => (
              <Link
                key={t.id}
                href={`/${tenant}/${project}/templates/${t.id}`}
                className="px-5 py-4 grid grid-cols-[1fr_auto_auto_auto] gap-4 items-center hover:bg-(--color-bg-muted)/40 transition"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <p className="font-medium">{t.name}</p>
                    <code className="text-xs font-mono text-(--color-fg-muted) bg-(--color-bg-muted) px-1.5 py-0.5 rounded">
                      {t.slug}
                    </code>
                  </div>
                  {t.description ? (
                    <p className="text-sm text-(--color-fg-muted) truncate">{t.description}</p>
                  ) : null}
                  {t.tags.length > 0 ? (
                    <div className="mt-1 flex flex-wrap gap-1">
                      {t.tags.map((tag) => (
                        <span key={tag} className="rounded-full bg-(--color-bg-muted) px-2 py-0.5 text-[11px]">
                          {tag}
                        </span>
                      ))}
                    </div>
                  ) : null}
                </div>
                <span
                  className={cn(
                    'rounded-full px-2 py-0.5 text-xs font-medium',
                    t.status === 'APPROVED'
                      ? 'bg-(--color-success)/15 text-(--color-success)'
                      : t.status === 'REJECTED'
                        ? 'bg-(--color-danger)/15 text-(--color-danger)'
                        : t.status === 'ARCHIVED'
                          ? 'bg-(--color-bg-muted)'
                          : 'bg-(--color-warning)/15',
                  )}
                >
                  {t.status}
                </span>
                <span className="text-xs text-(--color-fg-muted) tabular-nums">
                  v{t.versions[0]?.version ?? 0} · {t.versions.length} version{t.versions.length === 1 ? '' : 's'}
                </span>
                <span className="text-xs text-(--color-fg-muted) tabular-nums">
                  {new Date(t.updatedAt).toLocaleDateString()}
                </span>
              </Link>
            ))}
          </div>
        )}
      </section>
      {showGallery ? (
        <TemplateGalleryModal
          tenant={tenant}
          project={project}
          onClose={() => setShowGallery(false)}
        />
      ) : null}
    </div>
  );
}
