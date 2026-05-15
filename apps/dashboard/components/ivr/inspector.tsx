'use client';

import { Input, Label, Textarea } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Trash2 } from 'lucide-react';
import type { IVRNode, IVRStep } from './dsl';

const KINDS = [
  'say',
  'gather',
  'dial',
  'transfer',
  'record',
  'redirect',
  'ai_agent',
  'pause',
  'reject',
  'hangup',
] as const;

interface Props {
  node: IVRNode | null;
  onPatch: (updater: (n: IVRNode) => IVRNode) => void;
  onDelete: () => void;
}

export function Inspector({ node, onPatch, onDelete }: Props) {
  if (!node) {
    return (
      <p className="p-4 text-sm text-(--color-fg-muted)">
        Select a step to edit. Steps run top-to-bottom; drag to reorder.
      </p>
    );
  }
  const args = (node.data.args ?? {}) as Record<string, unknown>;
  const setArg = (k: string, v: unknown) =>
    onPatch((n) => ({ ...n, data: { ...n.data, args: { ...((n.data.args ?? {}) as object), [k]: v } } }));

  return (
    <div className="p-4 space-y-3">
      <div>
        <Label htmlFor="kind">Kind</Label>
        <select
          id="kind"
          value={node.data.kind}
          onChange={(e) =>
            onPatch((n) => ({ ...n, data: { ...n.data, kind: e.target.value, args: {} } }))
          }
          className="h-10 w-full rounded-md border border-(--color-border) bg-(--color-bg) px-3 text-sm"
        >
          {KINDS.map((k) => (
            <option key={k} value={k}>{k}</option>
          ))}
        </select>
      </div>

      {node.data.kind === 'say' ? (
        <>
          <div>
            <Label htmlFor="text" hint="Use {{from}}, {{to}}, {{callSid}} for substitution.">
              Text
            </Label>
            <Textarea
              id="text"
              rows={3}
              value={String(args.text ?? '')}
              onChange={(e) => setArg('text', e.target.value)}
            />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <Label htmlFor="voice">Voice</Label>
              <Input
                id="voice"
                value={String(args.voice ?? '')}
                placeholder="Polly.Joanna"
                onChange={(e) => setArg('voice', e.target.value)}
              />
            </div>
            <div>
              <Label htmlFor="lang">Language</Label>
              <Input
                id="lang"
                value={String(args.language ?? '')}
                placeholder="en-US"
                onChange={(e) => setArg('language', e.target.value)}
              />
            </div>
          </div>
        </>
      ) : null}

      {node.data.kind === 'gather' ? (
        <>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <Label htmlFor="input">Input</Label>
              <select
                id="input"
                value={String(args.input ?? 'dtmf')}
                onChange={(e) => setArg('input', e.target.value)}
                className="h-10 w-full rounded-md border border-(--color-border) bg-(--color-bg) px-3 text-sm"
              >
                <option value="dtmf">DTMF</option>
                <option value="speech">Speech</option>
              </select>
            </div>
            <div>
              <Label htmlFor="digits">numDigits</Label>
              <Input
                id="digits"
                value={String(args.numDigits ?? '')}
                onChange={(e) => setArg('numDigits', e.target.value)}
              />
            </div>
          </div>
          <div>
            <Label htmlFor="gact">Action URL</Label>
            <Input
              id="gact"
              value={String(args.action ?? '')}
              placeholder="https://your-app.com/ivr/menu1"
              onChange={(e) => setArg('action', e.target.value)}
            />
          </div>
          <PromptEditor node={node} onPatch={onPatch} />
        </>
      ) : null}

      {node.data.kind === 'dial' || node.data.kind === 'transfer' ? (
        <>
          <div>
            <Label htmlFor="to">To</Label>
            <Input
              id="to"
              value={String(args.to ?? '')}
              placeholder="+15555550100 or sip:agent@..."
              onChange={(e) => setArg('to', e.target.value)}
            />
          </div>
          <div>
            <Label htmlFor="cid">Caller ID</Label>
            <Input
              id="cid"
              value={String(args.callerId ?? '')}
              onChange={(e) => setArg('callerId', e.target.value)}
            />
          </div>
        </>
      ) : null}

      {node.data.kind === 'record' ? (
        <>
          <div>
            <Label htmlFor="ract">Action URL</Label>
            <Input
              id="ract"
              value={String(args.action ?? '')}
              onChange={(e) => setArg('action', e.target.value)}
            />
          </div>
          <div>
            <Label htmlFor="rmax">Max length (s)</Label>
            <Input
              id="rmax"
              type="number"
              value={String(args.maxLength ?? 120)}
              onChange={(e) => setArg('maxLength', Number(e.target.value))}
            />
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={String(args.transcribe ?? '') === 'true'}
              onChange={(e) => setArg('transcribe', e.target.checked ? 'true' : 'false')}
            />
            Transcribe
          </label>
        </>
      ) : null}

      {node.data.kind === 'redirect' ? (
        <div>
          <Label htmlFor="url">URL</Label>
          <Input
            id="url"
            value={String(args.url ?? '')}
            onChange={(e) => setArg('url', e.target.value)}
          />
        </div>
      ) : null}

      {node.data.kind === 'ai_agent' ? (
        <>
          <div>
            <Label htmlFor="aid" hint="Agent must have channel=VOICE enabled.">
              Agent ID
            </Label>
            <Input
              id="aid"
              value={String(args.agentId ?? '')}
              onChange={(e) => setArg('agentId', e.target.value)}
            />
          </div>
          <div>
            <Label htmlFor="conv">Conversation ID</Label>
            <Input
              id="conv"
              value={String(args.conversationId ?? '')}
              onChange={(e) => setArg('conversationId', e.target.value)}
            />
          </div>
        </>
      ) : null}

      {node.data.kind === 'pause' ? (
        <div>
          <Label htmlFor="plen">Length (s)</Label>
          <Input
            id="plen"
            type="number"
            value={String(args.length ?? 1)}
            onChange={(e) => setArg('length', Number(e.target.value))}
          />
        </div>
      ) : null}

      <div className="pt-3 border-t border-(--color-border)">
        <Button variant="ghost" className="w-full text-(--color-danger)" onClick={onDelete}>
          <Trash2 className="size-4" />
          Delete step
        </Button>
      </div>
    </div>
  );
}

function PromptEditor({
  node,
  onPatch,
}: {
  node: IVRNode;
  onPatch: (updater: (n: IVRNode) => IVRNode) => void;
}) {
  const prompt = (node.data.prompt ?? []) as IVRStep[];
  function update(next: IVRStep[]) {
    onPatch((n) => ({ ...n, data: { ...n.data, prompt: next } }));
  }
  return (
    <div className="space-y-2 border-t border-(--color-border) pt-3">
      <div className="flex items-center justify-between">
        <Label htmlFor="prompt" hint="Plays before listening for input.">
          Prompt
        </Label>
        <Button
          variant="outline"
          size="sm"
          onClick={() => update([...prompt, { kind: 'say', args: { text: '' } }])}
        >
          + Say
        </Button>
      </div>
      {prompt.length === 0 ? (
        <p className="text-xs text-(--color-fg-muted)">No prompt yet. Add a say step above.</p>
      ) : (
        prompt.map((p, i) => (
          <div key={i} className="flex gap-2">
            <Input
              value={String((p.args as Record<string, unknown> | undefined)?.text ?? '')}
              onChange={(e) => {
                const next = [...prompt];
                next[i] = { ...p, args: { ...((p.args as object | undefined) ?? {}), text: e.target.value } };
                update(next);
              }}
              placeholder="Press 1 for sales, 2 for support…"
            />
            <Button variant="ghost" size="icon" onClick={() => update(prompt.filter((_, j) => j !== i))}>
              <Trash2 className="size-4 text-(--color-danger)" />
            </Button>
          </div>
        ))
      )}
    </div>
  );
}
