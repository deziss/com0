'use client';

// Shared agent edit form. Used by both the New and Edit pages so the field
// layout + validation lives in one place. Caller decides what to do with
// the values (POST or PATCH); the form just collects them.

import { useState, useEffect } from 'react';
import { Input, Label, Textarea } from '@/components/ui/input';
import { JsonEditor } from '@/components/compose/json-editor';
import { cn } from '@/lib/utils';

const KINDS = [
  { value: 'AUTORESPONDER', label: 'Auto-responder', hint: 'Replies on inbound channels.' },
  { value: 'IVR_VOICE', label: 'IVR voice', hint: 'Conversational replacement for touch-tone trees.' },
  { value: 'COPILOT', label: 'Co-pilot', hint: 'Suggests replies to a human agent — never sends.' },
  { value: 'WORKFLOW', label: 'Workflow', hint: 'Orchestrator triggered by events.' },
  { value: 'CLASSIFIER', label: 'Classifier', hint: 'Sentiment / intent / topic on every inbound.' },
] as const;

const MODEL_OPTIONS = [
  'anthropic:claude-opus-4-7',
  'anthropic:claude-sonnet-4-6',
  'anthropic:claude-haiku-4-5-20251001',
  'openai:gpt-5',
  'openai:gpt-5-mini',
  'google:gemini-2.5-pro',
  'mistral:mistral-large',
];

const TOOL_OPTIONS = [
  { id: 'send_message', label: 'send_message' },
  { id: 'lookup_contact', label: 'lookup_contact' },
  { id: 'query_kb', label: 'query_kb' },
  { id: 'transfer_to_human', label: 'transfer_to_human' },
];

const CHANNEL_OPTIONS = ['EMAIL', 'SMS', 'WHATSAPP', 'VOICE', 'PUSH', 'IN_APP'] as const;

export interface AgentFormValues {
  slug: string;
  name: string;
  description: string;
  kind: (typeof KINDS)[number]['value'];
  systemPrompt: string;
  modelRef: string;
  modelParams: Record<string, unknown>;
  allowedTools: string[];
  channels: string[];
}

export const emptyValues: AgentFormValues = {
  slug: '',
  name: '',
  description: '',
  kind: 'AUTORESPONDER',
  systemPrompt:
    'You are a helpful customer support assistant. Be concise. Use tools to look up customer ' +
    'data when needed. Hand off to a human if you are unsure.',
  modelRef: 'anthropic:claude-opus-4-7',
  modelParams: { temperature: 0.7, max_tokens: 2048 },
  allowedTools: ['lookup_contact', 'transfer_to_human'],
  channels: ['EMAIL', 'WHATSAPP'],
};

export function AgentForm({
  initial,
  slugLocked,
  onChange,
}: {
  initial?: Partial<AgentFormValues>;
  slugLocked?: boolean;
  onChange: (v: AgentFormValues, ok: boolean) => void;
}) {
  const [values, setValues] = useState<AgentFormValues>({ ...emptyValues, ...initial });
  const [paramsValid, setParamsValid] = useState(true);

  useEffect(() => {
    onChange(values, paramsValid && values.name.trim() !== '' && values.systemPrompt.trim() !== '');
  }, [values, paramsValid, onChange]);

  function patch<K extends keyof AgentFormValues>(k: K, v: AgentFormValues[K]) {
    setValues((prev) => ({ ...prev, [k]: v }));
  }

  return (
    <div className="space-y-5">
      <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-5 grid grid-cols-2 gap-4">
        <div>
          <Label htmlFor="aname">Name</Label>
          <Input id="aname" value={values.name} onChange={(e) => patch('name', e.target.value)} />
        </div>
        <div>
          <Label htmlFor="aslug" hint={slugLocked ? 'Slug is immutable.' : 'Letters, digits, hyphens.'}>
            Slug
          </Label>
          <Input
            id="aslug"
            value={values.slug}
            disabled={slugLocked}
            onChange={(e) => patch('slug', e.target.value)}
            placeholder={slugify(values.name)}
          />
        </div>
        <div className="col-span-2">
          <Label htmlFor="adesc">Description</Label>
          <Textarea
            id="adesc"
            rows={2}
            value={values.description}
            onChange={(e) => patch('description', e.target.value)}
          />
        </div>
        <div className="col-span-2">
          <Label htmlFor="akind">Kind</Label>
          <div id="akind" className="grid grid-cols-3 gap-2">
            {KINDS.map((k) => (
              <button
                type="button"
                key={k.value}
                onClick={() => patch('kind', k.value)}
                className={cn(
                  'rounded-lg border p-3 text-left text-sm transition',
                  values.kind === k.value
                    ? 'border-(--color-brand-600) bg-(--color-brand-600)/5'
                    : 'border-(--color-border) hover:border-(--color-fg-muted)',
                )}
              >
                <p className="font-medium">{k.label}</p>
                <p className="text-xs text-(--color-fg-muted) mt-0.5">{k.hint}</p>
              </button>
            ))}
          </div>
        </div>
      </section>

      <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-5 space-y-4">
        <header>
          <h2 className="text-base font-semibold">Brain</h2>
          <p className="text-xs text-(--color-fg-muted)">
            Editing system prompt or model settings creates a new immutable AgentVersion on save.
          </p>
        </header>
        <div>
          <Label htmlFor="aprompt">System prompt</Label>
          <Textarea
            id="aprompt"
            rows={9}
            value={values.systemPrompt}
            onChange={(e) => patch('systemPrompt', e.target.value)}
            className="font-mono text-xs"
          />
        </div>
        <div className="grid grid-cols-[1fr_240px] gap-4 items-start">
          <div>
            <Label htmlFor="amodel">Model</Label>
            <select
              id="amodel"
              value={values.modelRef}
              onChange={(e) => patch('modelRef', e.target.value)}
              className="h-10 w-full rounded-md border border-(--color-border) bg-(--color-bg) px-3 text-sm"
            >
              {MODEL_OPTIONS.map((m) => (
                <option key={m} value={m}>{m}</option>
              ))}
            </select>
          </div>
          <div>
            <Label htmlFor="aparams" hint="JSON. temperature, max_tokens, top_p.">Model params</Label>
            <JsonEditor
              value={values.modelParams}
              onChange={(next, _t, ok) => {
                setParamsValid(ok);
                if (ok) patch('modelParams', next as Record<string, unknown>);
              }}
              rows={4}
            />
          </div>
        </div>
      </section>

      <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-5 space-y-3">
        <header>
          <h2 className="text-base font-semibold">Tools</h2>
          <p className="text-xs text-(--color-fg-muted)">
            What the agent can do mid-run. Custom HTTP / webhook tools are added under the
            project's tool registry — they automatically appear here once defined.
          </p>
        </header>
        <div className="flex flex-wrap gap-2">
          {TOOL_OPTIONS.map((t) => {
            const on = values.allowedTools.includes(t.id);
            return (
              <button
                type="button"
                key={t.id}
                onClick={() =>
                  patch(
                    'allowedTools',
                    on
                      ? values.allowedTools.filter((x) => x !== t.id)
                      : [...values.allowedTools, t.id],
                  )
                }
                className={cn(
                  'rounded-full border px-3 py-1 text-xs font-mono transition',
                  on
                    ? 'border-(--color-brand-600) bg-(--color-brand-600) text-white'
                    : 'border-(--color-border) hover:bg-(--color-bg-muted)',
                )}
              >
                {t.label}
              </button>
            );
          })}
        </div>
      </section>

      <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-5 space-y-3">
        <header>
          <h2 className="text-base font-semibold">Channels</h2>
          <p className="text-xs text-(--color-fg-muted)">
            Channels this agent can act on. Inbound messages on these channels can auto-trigger it.
          </p>
        </header>
        <div className="flex flex-wrap gap-2">
          {CHANNEL_OPTIONS.map((c) => {
            const on = values.channels.includes(c);
            return (
              <button
                type="button"
                key={c}
                onClick={() =>
                  patch(
                    'channels',
                    on ? values.channels.filter((x) => x !== c) : [...values.channels, c],
                  )
                }
                className={cn(
                  'rounded-full border px-3 py-1 text-xs font-medium transition',
                  on
                    ? 'border-(--color-brand-600) bg-(--color-brand-600) text-white'
                    : 'border-(--color-border) hover:bg-(--color-bg-muted)',
                )}
              >
                {c}
              </button>
            );
          })}
        </div>
      </section>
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
