'use client';

import { use, useEffect, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { useQuery as useApolloQuery } from '@apollo/client';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input, Label, Textarea } from '@/components/ui/input';
import { JsonEditor } from '@/components/compose/json-editor';
import { api, Com0Error } from '@/lib/api/client';
import { PROJECT_BY_SLUG } from '@/lib/gql/queries';

const STARTER_VARIANTS = {
  EMAIL: {
    subject: 'Hello {{firstName}}',
    html: '<h1>Hi {{firstName}}</h1><p>Welcome to {{companyName}}.</p>',
    text: 'Hi {{firstName}}, welcome to {{companyName}}.',
  },
  SMS: { body: 'Hi {{firstName}}, your verification code is {{code}}.' },
  PUSH: { title: 'Hi {{firstName}}', body: 'You have a new message.' },
};

export default function NewTemplatePage({
  params,
}: {
  params: Promise<{ tenant: string; project: string }>;
}) {
  const { tenant, project } = use(params);
  const router = useRouter();

  const { data: projectData } = useApolloQuery<{ project: { id: string } | null }>(PROJECT_BY_SLUG, {
    variables: { tenantId: tenant, slug: project },
  });
  const projectId = projectData?.project?.id;

  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [description, setDescription] = useState('');
  const [category, setCategory] = useState<'marketing' | 'utility' | 'auth'>('utility');
  const [variants, setVariants] = useState<Record<string, unknown>>(STARTER_VARIANTS);
  const [variantsValid, setVariantsValid] = useState(true);

  // Hydrate from the gallery picker. The gallery modal stashes the seed
  // in sessionStorage rather than the URL because the variants payload
  // can be multi-kilobyte. We read once and clear so a subsequent reload
  // of /templates/new lands on the blank starter again.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const seed = sessionStorage.getItem('com0_gallery_seed');
    if (!seed) return;
    try {
      const parsed = JSON.parse(seed) as {
        name?: string;
        category?: 'marketing' | 'utility' | 'auth';
        variants?: Record<string, unknown>;
      };
      if (parsed.name) setName(parsed.name);
      if (parsed.category) setCategory(parsed.category);
      if (parsed.variants) setVariants(parsed.variants);
    } catch {
      /* ignore — fall through to blank starter */
    }
    sessionStorage.removeItem('com0_gallery_seed');
  }, []);

  const create = useMutation({
    mutationFn: () => {
      if (!projectId) throw new Error('Project not loaded');
      return api<{ id: string; slug: string }>({
        method: 'POST',
        path: `/v1/tenants/${tenant}/projects/${projectId}/templates`,
        body: { name, slug: slug.trim() || slugSuggested, description: description || undefined, category, variants },
      });
    },
    onSuccess: (tpl) => {
      toast.success(`Template ${tpl.slug} created`);
      router.push(`/${tenant}/${project}/templates/${tpl.id}`);
    },
    onError: (err) =>
      toast.error(err instanceof Com0Error ? err.message : (err as Error).message),
  });

  const slugSuggested = slug.trim() === '' && name.trim() !== '' ? slugify(name) : slug;

  return (
    <div className="space-y-5 max-w-4xl">
      <header>
        <h1 className="text-2xl font-semibold">New template</h1>
        <p className="text-sm text-(--color-fg-muted)">
          One template, many channels. Variants are keyed by channel name (EMAIL, SMS, …) and
          rendered server-side at send.
        </p>
      </header>

      <section className="grid grid-cols-2 gap-4 rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-5">
        <div>
          <Label htmlFor="tname">Name</Label>
          <Input id="tname" value={name} onChange={(e) => setName(e.target.value)} placeholder="Welcome email" />
        </div>
        <div>
          <Label htmlFor="tslug" hint="Letters, digits, hyphens. Used in API calls.">Slug</Label>
          <Input
            id="tslug"
            value={slug}
            onChange={(e) => setSlug(e.target.value)}
            placeholder={slugSuggested || 'welcome-email'}
          />
        </div>
        <div className="col-span-2">
          <Label htmlFor="tdesc">Description</Label>
          <Textarea
            id="tdesc"
            rows={2}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="What this template is for."
          />
        </div>
        <div>
          <Label htmlFor="tcat" hint="Required for WhatsApp HSM templates.">Category</Label>
          <select
            id="tcat"
            value={category}
            onChange={(e) => setCategory(e.target.value as 'marketing' | 'utility' | 'auth')}
            className="h-10 w-full rounded-md border border-(--color-border) bg-(--color-bg) px-3 text-sm"
          >
            <option value="utility">utility</option>
            <option value="marketing">marketing</option>
            <option value="auth">auth</option>
          </select>
        </div>
      </section>

      <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-5">
        <header className="mb-3">
          <h2 className="text-base font-semibold">Variants</h2>
          <p className="text-xs text-(--color-fg-muted)">
            JSON keyed by channel — <code>EMAIL</code>, <code>SMS</code>, <code>WHATSAPP</code>,{' '}
            <code>PUSH</code>, etc. Append <code>.en</code> / <code>.fr</code> for locales.
          </p>
        </header>
        <JsonEditor
          value={variants}
          onChange={(next, _t, ok) => {
            setVariantsValid(ok);
            if (ok) setVariants(next as Record<string, unknown>);
          }}
          rows={20}
        />
      </section>

      <footer className="flex justify-end gap-2">
        <Button variant="outline" onClick={() => router.push(`/${tenant}/${project}/templates`)}>
          Cancel
        </Button>
        <Button
          onClick={() => create.mutate()}
          disabled={
            !name.trim() ||
            !(slug.trim() || slugSuggested.trim()) ||
            !variantsValid ||
            create.isPending ||
            !projectId
          }
        >
          {create.isPending ? 'Creating…' : 'Create template'}
        </Button>
      </footer>
    </div>
  );
}

function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}
