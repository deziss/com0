'use client';

// Bulk send tool. Customers upload a CSV, map columns to template
// variables (or to the literal `to` / `body.text` fields when no
// template is involved), preview the first 5 substitutions, then ship.
//
// Backed by /v1/messages/batch — the existing endpoint already accepts
// up to 10k messages per request. Anything bigger we chunk client-side
// into 5k batches and stream the results back to the page so a 50k-row
// run shows progress instead of a frozen tab.

'use client';

import { use, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useMutation } from '@tanstack/react-query';
import { useQuery } from '@apollo/client';
import { toast } from 'sonner';
import { ArrowLeft, FileSpreadsheet, Send, Upload } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input, Label } from '@/components/ui/input';
import { parseCsv, type ParsedCsv } from '@/components/compose/csv';
import { api } from '@/lib/api/client';
import { PROJECT_BY_SLUG } from '@/lib/gql/queries';
import { cn } from '@/lib/utils';

const CHANNELS = ['EMAIL', 'SMS', 'WHATSAPP', 'PUSH'] as const;
const BATCH = 5000;

interface BatchRunResult {
  totalRows: number;
  succeeded: number;
  failed: number;
  failures: Array<{ row: number; error: string }>;
}

interface RawBatchOutput {
  count: number;
  results: Array<{ ok: boolean; id?: string; error?: string }>;
}

export default function BulkComposePage({
  params,
}: {
  params: Promise<{ tenant: string; project: string }>;
}) {
  const { tenant, project } = use(params);
  const [parsed, setParsed] = useState<ParsedCsv | null>(null);
  const [channel, setChannel] = useState<(typeof CHANNELS)[number]>('SMS');
  const [toColumn, setToColumn] = useState<string>('');
  const [textColumn, setTextColumn] = useState<string>('');
  const [templateId, setTemplateId] = useState<string>('');
  const [templateVarMap, setTemplateVarMap] = useState<Record<string, string>>({});
  const [run, setRun] = useState<BatchRunResult | null>(null);
  const [running, setRunning] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const { data: projectData } = useQuery<{ project: { id: string } | null }>(PROJECT_BY_SLUG, {
    variables: { tenantId: tenant, slug: project },
  });
  const projectId = projectData?.project?.id ?? '';

  function onFile(f: File | null) {
    if (!f) return;
    if (f.size > 10 * 1024 * 1024) {
      toast.error('CSV too large (max 10 MB). Split into multiple files for now.');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const text = String(reader.result ?? '');
      const result = parseCsv(text);
      setParsed(result);
      // Auto-pick the obvious destination column.
      const guess = result.headers.find((h) => /^(to|email|phone|recipient)$/i.test(h));
      if (guess) setToColumn(guess);
      const textGuess = result.headers.find((h) => /^(text|body|message)$/i.test(h));
      if (textGuess) setTextColumn(textGuess);
      for (const w of result.warnings) toast.message(w);
    };
    reader.readAsText(f);
  }

  const previews = useMemo(() => {
    if (!parsed || !toColumn) return [];
    return parsed.rows.slice(0, 5).map((row) => ({
      to: row[toColumn] ?? '',
      preview: previewBody(channel, row, textColumn, templateId, templateVarMap),
    }));
  }, [parsed, toColumn, textColumn, channel, templateId, templateVarMap]);

  const send = useMutation({
    mutationFn: async () => {
      if (!parsed) throw new Error('upload a file first');
      if (!toColumn) throw new Error('pick the recipient column');
      setRunning(true);
      setRun({ totalRows: parsed.rows.length, succeeded: 0, failed: 0, failures: [] });

      // Chunk + stream — the platform's /v1/messages/batch caps at 10k
      // per request; we use 5k here so the UI updates between batches
      // even on a flaky link.
      let idx = 0;
      for (let start = 0; start < parsed.rows.length; start += BATCH) {
        const slice = parsed.rows.slice(start, start + BATCH);
        const messages = slice.map((row) => buildMessage(channel, row, toColumn, textColumn, templateId, templateVarMap));
        const out = await api<RawBatchOutput>({
          method: 'POST',
          path: `/v1/tenants/${tenant}/projects/${projectId}/messages/batch`,
          body: { messages },
        });
        let succeeded = 0;
        let failed = 0;
        const failures: Array<{ row: number; error: string }> = [];
        for (let i = 0; i < out.results.length; i++) {
          const r = out.results[i];
          if (r.ok) succeeded++;
          else {
            failed++;
            failures.push({ row: idx + i + 2, error: r.error ?? 'unknown' });
          }
        }
        idx += slice.length;
        setRun((prev) =>
          prev
            ? {
                totalRows: prev.totalRows,
                succeeded: prev.succeeded + succeeded,
                failed: prev.failed + failed,
                failures: prev.failures.concat(failures).slice(0, 50),
              }
            : null,
        );
      }
      setRunning(false);
    },
    onError: (err) => {
      setRunning(false);
      toast.error((err as Error).message);
    },
  });

  const ready = parsed && toColumn && (templateId || textColumn) && !running;

  return (
    <div className="space-y-5 max-w-4xl">
      <header className="flex items-end justify-between">
        <div>
          <h1 className="text-2xl font-semibold">Bulk send</h1>
          <p className="text-sm text-(--color-fg-muted)">
            Upload a CSV, map columns to template variables, ship up to 100 000 rows in one go.
          </p>
        </div>
        <Button asChild variant="outline" size="sm">
          <Link href={`/${tenant}/${project}/compose`}>
            <ArrowLeft className="size-4" /> Back to compose
          </Link>
        </Button>
      </header>

      <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-5 space-y-3">
        <h2 className="text-base font-semibold">1. Upload CSV</h2>
        {!parsed ? (
          <button
            type="button"
            onClick={() => fileRef.current?.click()}
            className="w-full rounded-lg border-2 border-dashed border-(--color-border) hover:border-(--color-brand-600) p-8 text-center transition"
          >
            <Upload className="size-6 mx-auto text-(--color-fg-muted)" />
            <p className="mt-2 text-sm font-medium">Click to choose a CSV</p>
            <p className="text-xs text-(--color-fg-muted)">
              First row is the header. UTF-8. Max 10 MB / 100k rows.
            </p>
          </button>
        ) : (
          <div className="rounded-lg border border-(--color-border) p-3 flex items-center gap-3">
            <FileSpreadsheet className="size-5 text-(--color-fg-muted)" />
            <p className="text-sm flex-1">
              <strong>{parsed.rows.length.toLocaleString()}</strong> rows ·{' '}
              <span className="text-(--color-fg-muted)">{parsed.headers.length} columns</span>
            </p>
            <Button variant="ghost" size="sm" onClick={() => setParsed(null)}>
              Replace
            </Button>
          </div>
        )}
        <input
          ref={fileRef}
          type="file"
          accept=".csv,text/csv"
          className="hidden"
          onChange={(e) => onFile(e.target.files?.[0] ?? null)}
        />
      </section>

      {parsed ? (
        <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-5 space-y-4">
          <h2 className="text-base font-semibold">2. Map columns</h2>
          <div className="grid grid-cols-3 gap-3">
            <div>
              <Label htmlFor="ch">Channel</Label>
              <select
                id="ch"
                value={channel}
                onChange={(e) => setChannel(e.target.value as typeof channel)}
                className="h-10 w-full rounded-md border border-(--color-border) bg-(--color-bg) px-3 text-sm"
              >
                {CHANNELS.map((c) => (
                  <option key={c} value={c}>{c}</option>
                ))}
              </select>
            </div>
            <div>
              <Label htmlFor="tc" hint="Which column holds the recipient">
                To column
              </Label>
              <select
                id="tc"
                value={toColumn}
                onChange={(e) => setToColumn(e.target.value)}
                className="h-10 w-full rounded-md border border-(--color-border) bg-(--color-bg) px-3 text-sm"
              >
                <option value="">—</option>
                {parsed.headers.map((h) => (
                  <option key={h} value={h}>{h}</option>
                ))}
              </select>
            </div>
            <div>
              <Label htmlFor="tpl" hint="Optional. If set, columns map to template variables.">
                Template ID
              </Label>
              <Input
                id="tpl"
                value={templateId}
                onChange={(e) => setTemplateId(e.target.value)}
                placeholder="leave blank for raw body"
              />
            </div>
          </div>

          {!templateId ? (
            <div>
              <Label htmlFor="bc" hint="Column whose value becomes the message body.">
                Body column
              </Label>
              <select
                id="bc"
                value={textColumn}
                onChange={(e) => setTextColumn(e.target.value)}
                className="h-10 w-full rounded-md border border-(--color-border) bg-(--color-bg) px-3 text-sm"
              >
                <option value="">—</option>
                {parsed.headers.map((h) => (
                  <option key={h} value={h}>{h}</option>
                ))}
              </select>
            </div>
          ) : (
            <div>
              <Label htmlFor="vm" hint="Comma-separated variable=column pairs. Empty = pass row through.">
                Template variables
              </Label>
              <Input
                id="vm"
                placeholder="firstName=name, code=code"
                value={Object.entries(templateVarMap).map(([k, v]) => `${k}=${v}`).join(', ')}
                onChange={(e) => setTemplateVarMap(parseVarMap(e.target.value))}
              />
            </div>
          )}

          <details className="rounded-lg border border-(--color-border) bg-(--color-bg) p-3">
            <summary className="text-sm cursor-pointer">Preview first 5 sends</summary>
            <table className="w-full text-xs mt-2 font-mono">
              <thead className="text-(--color-fg-muted) text-left">
                <tr>
                  <th className="py-1 pr-3">To</th>
                  <th className="py-1">Preview</th>
                </tr>
              </thead>
              <tbody>
                {previews.map((p, i) => (
                  <tr key={i} className="border-t border-(--color-border)">
                    <td className="py-1 pr-3 align-top">{p.to || '—'}</td>
                    <td className="py-1 align-top whitespace-pre-wrap break-words">{p.preview}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </details>
        </section>
      ) : null}

      {parsed ? (
        <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-5">
          <header className="flex items-center justify-between">
            <h2 className="text-base font-semibold">3. Send</h2>
            <Button onClick={() => send.mutate()} disabled={!ready}>
              <Send className="size-4" />
              {running ? 'Sending…' : `Send ${parsed.rows.length.toLocaleString()} messages`}
            </Button>
          </header>
          {run ? (
            <div className="mt-3 space-y-2">
              <div className="h-2 rounded-full bg-(--color-bg-muted) overflow-hidden">
                <div
                  className="h-full bg-(--color-brand-600) transition-all"
                  style={{
                    width: `${Math.round(((run.succeeded + run.failed) / run.totalRows) * 100)}%`,
                  }}
                />
              </div>
              <p className="text-xs text-(--color-fg-muted) tabular-nums">
                <span className="text-(--color-success)">{run.succeeded.toLocaleString()} sent</span>
                {' · '}
                <span className={cn(run.failed > 0 && 'text-(--color-danger)')}>
                  {run.failed.toLocaleString()} failed
                </span>
                {' · '}
                {(run.totalRows - run.succeeded - run.failed).toLocaleString()} pending of{' '}
                {run.totalRows.toLocaleString()}
              </p>
              {run.failures.length > 0 ? (
                <details className="rounded-lg border border-(--color-border) bg-(--color-bg) p-3">
                  <summary className="text-sm cursor-pointer text-(--color-danger)">
                    First {run.failures.length} failure{run.failures.length === 1 ? '' : 's'}
                  </summary>
                  <ul className="mt-2 text-xs font-mono space-y-1">
                    {run.failures.map((f, i) => (
                      <li key={i}>
                        row {f.row}: {f.error}
                      </li>
                    ))}
                  </ul>
                </details>
              ) : null}
            </div>
          ) : null}
        </section>
      ) : null}

      {/* projectId is not used directly here yet — the endpoint scopes via API key.
          We still query it so the gallery + future scoped endpoints can land. */}
      <span hidden>{projectId}</span>
    </div>
  );
}

function buildMessage(
  channel: string,
  row: Record<string, string>,
  toColumn: string,
  textColumn: string,
  templateId: string,
  varMap: Record<string, string>,
) {
  const base: Record<string, unknown> = { channel, to: row[toColumn] ?? '' };
  if (templateId) {
    base.templateId = templateId;
    if (Object.keys(varMap).length > 0) {
      const vars: Record<string, string> = {};
      for (const [varName, col] of Object.entries(varMap)) {
        vars[varName] = row[col] ?? '';
      }
      base.templateVariables = vars;
    } else {
      base.templateVariables = row;
    }
    return base;
  }
  base.body = textColumn ? bodyForChannel(channel, row[textColumn] ?? '') : {};
  return base;
}

function bodyForChannel(channel: string, text: string): Record<string, unknown> {
  switch (channel) {
    case 'EMAIL':
      return { subject: text.slice(0, 78), text };
    case 'PUSH':
      return { body: text };
    default:
      return { text };
  }
}

function previewBody(
  channel: string,
  row: Record<string, string>,
  textColumn: string,
  templateId: string,
  varMap: Record<string, string>,
): string {
  if (templateId) {
    const vars = Object.keys(varMap).length
      ? Object.fromEntries(Object.entries(varMap).map(([k, c]) => [k, row[c] ?? '']))
      : row;
    return `tpl:${templateId} ${JSON.stringify(vars)}`;
  }
  if (!textColumn) return '(no body column selected)';
  void channel;
  return row[textColumn] ?? '';
}

function parseVarMap(s: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of s.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const [k, v] = trimmed.split('=').map((x) => x.trim());
    if (k && v) out[k] = v;
  }
  return out;
}
