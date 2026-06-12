'use client';

import { use, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useQuery as useApolloQuery } from '@apollo/client';
import { toast } from 'sonner';
import { Plus, Search, Trash2, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input, Label } from '@/components/ui/input';
import { api, Com0Error } from '@/lib/api/client';
import { PROJECT_BY_SLUG } from '@/lib/gql/queries';
import { formatDate } from '@/lib/utils';

interface ContactRow {
  id: string;
  externalId: string | null;
  email: string | null;
  phoneE164: string | null;
  whatsappE164: string | null;
  firstName: string | null;
  lastName: string | null;
  consentEmail: boolean;
  consentSms: boolean;
  consentWhatsapp: boolean;
  consentPush: boolean;
  consentVoice: boolean;
  createdAt: string;
  updatedAt: string;
}

interface ContactList {
  items: ContactRow[];
  nextCursor: string | null;
}

export default function ContactsPage({
  params,
}: {
  params: Promise<{ tenant: string; project: string }>;
}) {
  const { tenant, project } = use(params);
  const tenantId = tenant;
  const [search, setSearch] = useState('');
  const [showCreate, setShowCreate] = useState(false);

  const { data: projectData } = useApolloQuery<{ project: { id: string } | null }>(PROJECT_BY_SLUG, {
    variables: { tenantId, slug: project },
  });
  const projectId = projectData?.project?.id;
  const qc = useQueryClient();

  const list = useQuery<ContactList>({
    queryKey: ['contacts', tenantId, projectId, search],
    enabled: Boolean(projectId),
    queryFn: () =>
      api<ContactList>({
        method: 'GET',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/contacts`,
        query: { q: search || undefined, limit: 100 },
      }),
  });

  const remove = useMutation({
    mutationFn: (id: string) => {
      if (!projectId) throw new Error('Project not loaded');
      return api({
        method: 'DELETE',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/contacts/${id}`,
      });
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ['contacts', tenantId, projectId] }),
  });

  const items = list.data?.items ?? [];

  return (
    <div className="space-y-5">
      <header className="flex items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Contacts</h1>
          <p className="text-sm text-(--color-fg-muted)">
            Unified recipient identities — one row per person, all channels in one place.
          </p>
        </div>
        <div className="flex gap-2">
          <div className="relative">
            <Search className="size-4 absolute left-2.5 top-1/2 -translate-y-1/2 text-(--color-fg-muted)" />
            <Input
              className="pl-8 max-w-sm"
              placeholder="Search by email, phone, name…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          <Button onClick={() => setShowCreate(true)}>
            <Plus className="size-4" />
            Add contact
          </Button>
        </div>
      </header>

      {showCreate ? (
        <CreateContactCard
          tenantId={tenantId}
          projectId={projectId!}
          onClose={() => setShowCreate(false)}
          onCreated={() => qc.invalidateQueries({ queryKey: ['contacts', tenantId, projectId] })}
        />
      ) : null}

      <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) overflow-hidden">
        <table className="w-full text-sm">
          <thead className="bg-(--color-bg-muted) text-xs uppercase tracking-wider text-(--color-fg-muted)">
            <tr>
              <th className="px-4 py-2 text-left">Name</th>
              <th className="px-4 py-2 text-left">Email</th>
              <th className="px-4 py-2 text-left">Phone</th>
              <th className="px-4 py-2 text-left">Consent</th>
              <th className="px-4 py-2 text-right">Updated</th>
              <th className="w-12" />
            </tr>
          </thead>
          <tbody className="divide-y divide-(--color-border)">
            {list.isLoading ? (
              <tr><td colSpan={6} className="px-4 py-6 text-(--color-fg-muted)">Loading…</td></tr>
            ) : items.length === 0 ? (
              <tr>
                <td colSpan={6} className="px-4 py-6 text-(--color-fg-muted)">
                  {search ? 'No contacts match.' : 'No contacts yet. Add one or send a message — Com0 creates a contact on first interaction.'}
                </td>
              </tr>
            ) : (
              items.map((c) => (
                <tr key={c.id} className="hover:bg-(--color-bg-muted)/40">
                  <td className="px-4 py-2">
                    {[c.firstName, c.lastName].filter(Boolean).join(' ') || '—'}
                    {c.externalId ? (
                      <span className="ml-2 text-[11px] font-mono text-(--color-fg-muted)">
                        ext:{c.externalId}
                      </span>
                    ) : null}
                  </td>
                  <td className="px-4 py-2 font-mono text-xs">{c.email ?? '—'}</td>
                  <td className="px-4 py-2 font-mono text-xs">{c.phoneE164 ?? '—'}</td>
                  <td className="px-4 py-2 flex gap-1 flex-wrap">
                    {c.consentEmail ? <ConsentBadge label="email" /> : null}
                    {c.consentSms ? <ConsentBadge label="sms" /> : null}
                    {c.consentWhatsapp ? <ConsentBadge label="wa" /> : null}
                    {c.consentPush ? <ConsentBadge label="push" /> : null}
                    {c.consentVoice ? <ConsentBadge label="voice" /> : null}
                    {!c.consentEmail && !c.consentSms && !c.consentWhatsapp && !c.consentPush && !c.consentVoice ? (
                      <span className="text-xs text-(--color-fg-muted)">none</span>
                    ) : null}
                  </td>
                  <td className="px-4 py-2 text-right text-xs text-(--color-fg-muted) tabular-nums">
                    {formatDate(c.updatedAt)}
                  </td>
                  <td className="px-2">
                    <Button
                      variant="ghost"
                      size="icon"
                      onClick={() => {
                        if (window.confirm('Soft-delete this contact?')) remove.mutate(c.id);
                      }}
                      aria-label="Delete contact"
                    >
                      <Trash2 className="size-4 text-(--color-danger)" />
                    </Button>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </section>
    </div>
  );
}

function ConsentBadge({ label }: { label: string }) {
  return (
    <span className="rounded-full bg-(--color-success)/15 text-(--color-success) px-2 py-0.5 text-[11px] font-medium">
      {label}
    </span>
  );
}

function CreateContactCard({
  tenantId,
  projectId,
  onClose,
  onCreated,
}: {
  tenantId: string;
  projectId: string;
  onClose: () => void;
  onCreated: () => void;
}) {
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');

  const create = useMutation({
    mutationFn: () => {
      if (!projectId) throw new Error('Project not loaded');
      return api<ContactRow>({
        method: 'POST',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/contacts`,
        body: {
          email: email || undefined,
          phoneE164: phone || undefined,
          firstName: firstName || undefined,
          lastName: lastName || undefined,
        },
      });
    },
    onSuccess: () => {
      toast.success('Contact saved');
      onCreated();
      onClose();
    },
    onError: (err) => toast.error(err instanceof Com0Error ? err.message : (err as Error).message),
  });

  return (
    <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-5 relative">
      <Button
        variant="ghost"
        size="icon"
        className="absolute top-3 right-3"
        onClick={onClose}
        aria-label="Close"
      >
        <X className="size-4" />
      </Button>
      <h2 className="text-base font-semibold mb-4">Add contact</h2>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <Label htmlFor="cfn">First name</Label>
          <Input id="cfn" value={firstName} onChange={(e) => setFirstName(e.target.value)} />
        </div>
        <div>
          <Label htmlFor="cln">Last name</Label>
          <Input id="cln" value={lastName} onChange={(e) => setLastName(e.target.value)} />
        </div>
        <div>
          <Label htmlFor="cem">Email</Label>
          <Input id="cem" type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
        </div>
        <div>
          <Label htmlFor="cph">Phone (E.164)</Label>
          <Input id="cph" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="+15555550123" />
        </div>
      </div>
      <div className="flex justify-end mt-4 gap-2">
        <Button variant="outline" onClick={onClose}>Cancel</Button>
        <Button
          onClick={() => create.mutate()}
          disabled={create.isPending || (!email && !phone) || !projectId}
        >
          {create.isPending ? 'Saving…' : 'Save'}
        </Button>
      </div>
    </section>
  );
}
