// Stream tokens panel.
//
// Plan §5.1: customers can consume their own event stream via Pulsar
// (binary), KoP (Kafka client), HTTP long-poll, or SSE. This panel is
// the UI for issuing + revoking the bearer tokens those four surfaces
// share. Issued tokens are returned plaintext exactly once — we copy
// them to clipboard and force the operator to acknowledge before
// dismissing.

'use client';

import { useState } from 'react';
import { toast } from 'sonner';
import { AlertTriangle, Copy, KeyRound, Plus, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input, Label } from '@/components/ui/input';
import {
  IssueStreamTokenInput,
  IssuedStreamToken,
  StreamToken,
  useIssueStreamToken,
  useRevokeStreamToken,
  useStreamTokens,
} from '@/lib/hooks/use-pulsar-streams';

interface Props {
  tenantId: string;
}

const STREAMS: StreamToken['stream'][] = ['messages.v1', 'conversations.v1', 'audit.v1'];

export function StreamTokensPanel({ tenantId }: Props) {
  const list = useStreamTokens({ tenantId });
  const issue = useIssueStreamToken({ tenantId });
  const revoke = useRevokeStreamToken({ tenantId });

  const [stream, setStream] = useState<StreamToken['stream']>('messages.v1');
  const [subscription, setSubscription] = useState('');
  const [ttlDays, setTtlDays] = useState(180);
  // ``justIssued`` holds the plaintext token for the single render after
  // creation — we never persist it to React state long-term.
  const [justIssued, setJustIssued] = useState<IssuedStreamToken | null>(null);

  const onIssue = () => {
    const trimmed = subscription.trim();
    if (!trimmed) {
      toast.error('subscription name is required');
      return;
    }
    const input: IssueStreamTokenInput = { stream, subscription: trimmed, ttlDays };
    issue.mutate(input, {
      onSuccess: (token) => {
        setJustIssued(token);
        setSubscription('');
      },
      onError: (err) => toast.error(`Issue failed: ${err.message}`),
    });
  };

  const onRevoke = (id: string) => {
    if (!confirm('Revoke this token? Any client using it loses access immediately.')) return;
    revoke.mutate({ id }, { onError: (err) => toast.error(`Revoke failed: ${err.message}`) });
  };

  return (
    <section className="space-y-4 rounded-lg border border-border bg-card p-4">
      <header className="flex items-center gap-2">
        <KeyRound className="size-4 text-muted-foreground" aria-hidden />
        <div>
          <h3 className="text-sm font-semibold">Stream consumer tokens</h3>
          <p className="text-xs text-muted-foreground">
            Issue bearer tokens for Pulsar / Kafka (KoP) / HTTP-SSE clients. Stripe-style: shown
            once.
          </p>
        </div>
      </header>

      {justIssued ? <PlaintextTokenCallout token={justIssued} onDismiss={() => setJustIssued(null)} /> : null}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
        <div className="space-y-1">
          <Label htmlFor="stream">Stream</Label>
          <select
            id="stream"
            value={stream}
            onChange={(e) => setStream(e.target.value as StreamToken['stream'])}
            className="block h-9 w-full rounded-md border border-input bg-background px-2 text-sm"
          >
            {STREAMS.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </div>
        <div className="space-y-1">
          <Label htmlFor="sub">Subscription / consumer group</Label>
          <Input
            id="sub"
            value={subscription}
            onChange={(e) => setSubscription(e.target.value)}
            placeholder="my-warehouse-loader"
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="ttl">TTL (days)</Label>
          <Input
            id="ttl"
            type="number"
            value={ttlDays}
            onChange={(e) => setTtlDays(Math.max(1, Math.min(730, Number(e.target.value) || 180)))}
          />
        </div>
        <div className="flex items-end">
          <Button onClick={onIssue} disabled={issue.isPending} className="w-full">
            <Plus className="mr-1 size-4" aria-hidden />
            {issue.isPending ? 'Issuing…' : 'Issue token'}
          </Button>
        </div>
      </div>

      <div className="overflow-hidden rounded-md border border-border">
        <table className="w-full text-sm">
          <thead className="bg-muted/40 text-left text-xs uppercase text-muted-foreground">
            <tr>
              <th className="px-3 py-2">Stream</th>
              <th className="px-3 py-2">Subscription</th>
              <th className="px-3 py-2">Created</th>
              <th className="px-3 py-2">Last used</th>
              <th className="px-3 py-2">Expires</th>
              <th className="px-3 py-2" aria-label="actions" />
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {list.isLoading && (
              <tr>
                <td colSpan={6} className="px-3 py-6 text-center text-muted-foreground">
                  Loading…
                </td>
              </tr>
            )}
            {list.data?.length === 0 && (
              <tr>
                <td colSpan={6} className="px-3 py-6 text-center text-muted-foreground">
                  No tokens issued yet.
                </td>
              </tr>
            )}
            {list.data?.map((t) => (
              <tr key={t.id} className="text-xs">
                <td className="px-3 py-2 font-mono">{t.stream}</td>
                <td className="px-3 py-2">{t.subscription}</td>
                <td className="px-3 py-2">{formatRelative(t.createdAt)}</td>
                <td className="px-3 py-2">{t.lastUsedAt ? formatRelative(t.lastUsedAt) : '—'}</td>
                <td className="px-3 py-2">{t.expiresAt ? formatRelative(t.expiresAt) : 'never'}</td>
                <td className="px-3 py-2 text-right">
                  <button
                    onClick={() => onRevoke(t.id)}
                    className="text-destructive hover:underline"
                    disabled={revoke.isPending}
                  >
                    <Trash2 className="inline size-3.5" aria-hidden /> revoke
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function PlaintextTokenCallout({ token, onDismiss }: { token: IssuedStreamToken; onDismiss: () => void }) {
  const copy = (label: string, text: string) => {
    void navigator.clipboard.writeText(text);
    toast.success(`${label} copied`);
  };
  return (
    <div className="rounded-md border border-amber-500/40 bg-amber-500/5 p-3 text-sm">
      <div className="mb-2 flex items-center gap-2 font-medium">
        <AlertTriangle className="size-4 text-amber-600" aria-hidden />
        Copy this token now — it will not be shown again.
      </div>
      <div className="space-y-2">
        <CopyRow label="Bearer token" value={token.token} onCopy={() => copy('Token', token.token)} />
        <CopyRow
          label="Pulsar service URL"
          value={token.pulsarServiceUrl}
          onCopy={() => copy('Pulsar URL', token.pulsarServiceUrl)}
        />
        <CopyRow
          label="Kafka bootstrap (KoP)"
          value={token.kafkaBootstrap}
          onCopy={() => copy('Kafka bootstrap', token.kafkaBootstrap)}
        />
      </div>
      <div className="mt-3 text-right">
        <Button size="sm" variant="outline" onClick={onDismiss}>
          I've copied it
        </Button>
      </div>
    </div>
  );
}

function CopyRow({ label, value, onCopy }: { label: string; value: string; onCopy: () => void }) {
  return (
    <div className="flex items-center gap-2">
      <div className="w-44 shrink-0 text-xs text-muted-foreground">{label}</div>
      <code className="flex-1 overflow-x-auto rounded bg-muted px-2 py-1 font-mono text-xs">{value}</code>
      <Button size="sm" variant="ghost" onClick={onCopy} aria-label={`Copy ${label}`}>
        <Copy className="size-3.5" aria-hidden />
      </Button>
    </div>
  );
}

function formatRelative(iso: string): string {
  try {
    const t = new Date(iso).getTime();
    const diff = Date.now() - t;
    if (Math.abs(diff) < 60_000) return 'just now';
    const future = diff < 0;
    const m = Math.abs(diff) / 60_000;
    const unit =
      m < 60 ? `${Math.round(m)}m` : m < 1440 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`;
    return future ? `in ${unit}` : `${unit} ago`;
  } catch {
    return iso;
  }
}
