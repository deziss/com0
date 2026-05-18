'use client';

// BYOK panel — list, mint (one-shot reveal), enable/disable, delete.
// Wires the use-llm-credentials hooks into a Stripe-style "shown once"
// dialog for the cleartext key.

import { useState } from 'react';
import { toast } from 'sonner';
import { Copy, Key, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import {
  LlmProvider,
  useCreateLlmCredential,
  useDeleteLlmCredential,
  useLlmCredentials,
  useUpdateLlmCredential,
} from '@/lib/hooks';

const PROVIDERS: LlmProvider[] = ['anthropic', 'openai', 'google', 'mistral', 'azure'];

interface Props {
  tenantId: string;
}

export function ByokPanel({ tenantId }: Props) {
  const list = useLlmCredentials(tenantId);
  const create = useCreateLlmCredential(tenantId);
  const update = useUpdateLlmCredential(tenantId);
  const del = useDeleteLlmCredential(tenantId);

  const [provider, setProvider] = useState<LlmProvider>('anthropic');
  const [label, setLabel] = useState('');
  const [secret, setSecret] = useState('');
  const [endpoint, setEndpoint] = useState('');
  const [revealed, setRevealed] = useState<string | null>(null);

  const onSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!label || !secret) {
      toast.error('Label and secret are required');
      return;
    }
    create.mutate(
      { provider, label, secret, endpoint: endpoint || undefined },
      {
        onSuccess: (row) => {
          setLabel('');
          setSecret('');
          setEndpoint('');
          setRevealed(row.password ?? null);
          toast.success(`${provider} credential added`);
        },
        onError: (err) => toast.error(`Save failed: ${err.message}`),
      },
    );
  };

  return (
    <section className="space-y-5">
      <header>
        <h2 className="text-lg font-semibold">Bring your own key</h2>
        <p className="text-sm text-(--color-fg-muted)">
          Plug in your own provider keys for Anthropic, OpenAI, Google, Mistral, or Azure.
          We never store the cleartext — only an envelope-encrypted copy and a
          fingerprint. The secret is shown to you exactly once.
        </p>
      </header>

      <form onSubmit={onSubmit} className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <label className="space-y-1">
          <span className="text-xs text-(--color-fg-muted)">Provider</span>
          <select
            value={provider}
            onChange={(e) => setProvider(e.target.value as LlmProvider)}
            className="block h-9 w-full rounded-md border border-(--color-border) bg-(--color-bg-elevated) px-2 text-sm"
          >
            {PROVIDERS.map((p) => (
              <option key={p} value={p}>{p}</option>
            ))}
          </select>
        </label>
        <label className="space-y-1">
          <span className="text-xs text-(--color-fg-muted)">Label</span>
          <input
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder="prod key 2026"
            className="block h-9 w-full rounded-md border border-(--color-border) bg-(--color-bg-elevated) px-2 text-sm"
          />
        </label>
        <label className="md:col-span-2 space-y-1">
          <span className="text-xs text-(--color-fg-muted)">Secret</span>
          <input
            type="password"
            autoComplete="off"
            value={secret}
            onChange={(e) => setSecret(e.target.value)}
            placeholder="sk-…"
            className="block h-9 w-full rounded-md border border-(--color-border) bg-(--color-bg-elevated) px-2 font-mono text-xs"
          />
        </label>
        <label className="md:col-span-2 space-y-1">
          <span className="text-xs text-(--color-fg-muted)">Endpoint override (optional)</span>
          <input
            value={endpoint}
            onChange={(e) => setEndpoint(e.target.value)}
            placeholder="https://api.openai.com/v1"
            className="block h-9 w-full rounded-md border border-(--color-border) bg-(--color-bg-elevated) px-2 text-sm"
          />
        </label>
        <div className="md:col-span-2 flex justify-end">
          <Button type="submit" disabled={create.isPending}>
            <Key className="mr-1 size-4" />
            {create.isPending ? 'Adding…' : 'Add credential'}
          </Button>
        </div>
      </form>

      {revealed ? (
        <div className="rounded-md border border-amber-500/50 bg-amber-500/10 p-3 text-sm text-amber-700 dark:text-amber-300">
          <p className="mb-2 font-semibold">Copy this secret now — it won't be shown again.</p>
          <div className="flex items-center gap-2">
            <code className="flex-1 break-all rounded bg-amber-500/10 px-2 py-1 font-mono text-xs">
              {revealed}
            </code>
            <Button
              size="sm"
              variant="outline"
              onClick={async () => {
                await navigator.clipboard.writeText(revealed);
                toast.success('Copied');
              }}
            >
              <Copy className="size-3" />
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setRevealed(null)}>
              Dismiss
            </Button>
          </div>
        </div>
      ) : null}

      <div className="space-y-2">
        {list.isLoading ? (
          <p className="text-sm text-(--color-fg-muted)">Loading…</p>
        ) : (list.data ?? []).length === 0 ? (
          <p className="rounded-md border border-dashed border-(--color-border) p-6 text-center text-sm text-(--color-fg-muted)">
            No BYOK keys yet. Add one above to start routing your tenant's agent calls through your own provider.
          </p>
        ) : (
          <ul className="divide-y divide-(--color-border) rounded-md border border-(--color-border)">
            {(list.data ?? []).map((row) => (
              <li key={row.id} className="flex items-center gap-3 px-3 py-2 text-sm">
                <span className={cn('inline-block size-1.5 rounded-full',
                  row.enabled ? 'bg-emerald-500' : 'bg-(--color-fg-muted)')} />
                <span className="font-medium">{row.label}</span>
                <code className="font-mono text-xs text-(--color-fg-muted)">{row.provider}</code>
                <code className="ml-auto font-mono text-xs text-(--color-fg-muted)">
                  ••••{row.key_last4} · {row.key_fingerprint.slice(0, 8)}
                </code>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => update.mutate({ id: row.id, patch: { enabled: !row.enabled } })}
                >
                  {row.enabled ? 'Disable' : 'Enable'}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    if (confirm(`Delete the "${row.label}" credential?`)) del.mutate(row.id);
                  }}
                >
                  <Trash2 className="size-3" />
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
