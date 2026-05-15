'use client';

// Gallery picker. Opens from the Templates list page; selecting a card
// pre-fills the New Template form via the standard query params we
// already accept on /templates/new (?galleryId=...). The new-page route
// reads the id, looks up the variants, and starts the editor seeded.

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Search, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { filterGallery, type GalleryTemplate } from './gallery';
import { cn } from '@/lib/utils';

const CATEGORIES = [
  { id: 'all', label: 'All' },
  { id: 'auth', label: 'Auth' },
  { id: 'utility', label: 'Utility' },
  { id: 'lifecycle', label: 'Lifecycle' },
  { id: 'marketing', label: 'Marketing' },
] as const;

interface Props {
  tenant: string;
  project: string;
  onClose: () => void;
}

export function TemplateGalleryModal({ tenant, project, onClose }: Props) {
  const router = useRouter();
  const [category, setCategory] = useState<(typeof CATEGORIES)[number]['id']>('all');
  const [search, setSearch] = useState('');

  const items = filterGallery(category as GalleryTemplate['category'] | 'all', search);

  function pick(t: GalleryTemplate) {
    // Stash the variants in sessionStorage so we don't blow up the URL
    // with multi-kilobyte query strings. The new-template page reads
    // `com0_gallery_seed` on mount and clears it.
    sessionStorage.setItem(
      'com0_gallery_seed',
      JSON.stringify({
        name: t.name,
        category: t.category,
        variants: t.variants,
      }),
    );
    router.push(`/${tenant}/${project}/templates/new?galleryId=${t.id}`);
  }

  return (
    <div
      className="fixed inset-0 z-50 grid place-items-center bg-black/40 p-6"
      role="dialog"
      aria-modal
      onClick={onClose}
    >
      <div
        className="relative w-full max-w-3xl max-h-[85vh] rounded-xl border border-(--color-border) bg-(--color-bg-elevated) flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="px-5 py-4 border-b border-(--color-border) flex items-center justify-between">
          <div>
            <h2 className="text-base font-semibold">Start from a template</h2>
            <p className="text-xs text-(--color-fg-muted)">
              Curated starters with sensible defaults. You can edit anything before saving.
            </p>
          </div>
          <Button variant="ghost" size="icon" onClick={onClose} aria-label="Close gallery">
            <X className="size-4" />
          </Button>
        </header>

        <div className="px-5 py-3 border-b border-(--color-border) flex flex-wrap gap-2 items-center">
          {CATEGORIES.map((c) => (
            <button
              type="button"
              key={c.id}
              onClick={() => setCategory(c.id)}
              className={cn(
                'rounded-full px-3 py-1 text-xs font-medium border transition',
                category === c.id
                  ? 'border-(--color-brand-600) bg-(--color-brand-600) text-white'
                  : 'border-(--color-border) hover:bg-(--color-bg-muted)',
              )}
            >
              {c.label}
            </button>
          ))}
          <div className="relative ml-auto">
            <Search className="size-4 absolute left-2.5 top-1/2 -translate-y-1/2 text-(--color-fg-muted)" />
            <Input
              className="pl-8 max-w-xs"
              placeholder="Search…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-5 grid grid-cols-2 gap-3">
          {items.length === 0 ? (
            <p className="col-span-2 text-sm text-(--color-fg-muted) py-12 text-center">
              No templates match.
            </p>
          ) : (
            items.map((t) => (
              <button
                type="button"
                key={t.id}
                onClick={() => pick(t)}
                className="text-left rounded-lg border border-(--color-border) bg-(--color-bg) p-4 hover:border-(--color-brand-600) hover:bg-(--color-bg-elevated) transition"
              >
                <div className="flex items-center gap-2">
                  <p className="font-medium">{t.name}</p>
                  <span className="text-[10px] uppercase tracking-wider text-(--color-fg-muted) bg-(--color-bg-muted) px-1.5 py-0.5 rounded">
                    {t.category}
                  </span>
                </div>
                <p className="text-xs text-(--color-fg-muted) mt-1">{t.description}</p>
                <div className="mt-2 flex flex-wrap gap-1">
                  {t.channels.map((c) => (
                    <span
                      key={c}
                      className="rounded-full bg-(--color-bg-muted) px-2 py-0.5 text-[11px] font-mono"
                    >
                      {c}
                    </span>
                  ))}
                </div>
              </button>
            ))
          )}
        </div>

        <footer className="px-5 py-3 border-t border-(--color-border) text-xs text-(--color-fg-muted) flex items-center justify-between">
          <span>Browse {items.length} template{items.length === 1 ? '' : 's'}</span>
          <button
            type="button"
            onClick={() => {
              sessionStorage.removeItem('com0_gallery_seed');
              router.push(`/${tenant}/${project}/templates/new`);
            }}
            className="text-(--color-brand-600) hover:underline"
          >
            Start from blank →
          </button>
        </footer>
      </div>
    </div>
  );
}
