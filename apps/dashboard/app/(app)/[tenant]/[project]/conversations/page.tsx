'use client';

import { use, useMemo, useState } from 'react';
import { gql, useQuery } from '@apollo/client';
import { PROJECT_BY_SLUG } from '@/lib/gql/queries';
import { cn } from '@/lib/utils';

const CONVERSATIONS = gql`
  query Conversations($projectId: String!, $state: ConversationState, $limit: Int) {
    conversations(projectId: $projectId, state: $state, limit: $limit) {
      id
      primaryChannel
      participatingChannels
      state
      aiSummary
      sentimentScore
      messageCount
      contact { id email phoneE164 firstName lastName }
      updatedAt
    }
  }
`;

const CONVERSATION = gql`
  query Conversation($id: String!) {
    conversation(id: $id) {
      conversation {
        id primaryChannel state messageCount aiSummary
        contact { email phoneE164 firstName lastName }
        updatedAt
      }
      messages {
        id channel toIdentifier fromIdentifier subject createdAt status
      }
    }
  }
`;

interface ConversationSummary {
  id: string;
  primaryChannel: string;
  participatingChannels: string[];
  state: 'OPEN' | 'PENDING' | 'RESOLVED' | 'ARCHIVED';
  aiSummary: string | null;
  sentimentScore: number | null;
  messageCount: number;
  contact: {
    id?: string;
    email?: string;
    phoneE164?: string;
    firstName?: string;
    lastName?: string;
  } | null;
  updatedAt: string;
}

interface ConversationDetail {
  conversation: {
    id: string;
    primaryChannel: string;
    state: string;
    messageCount: number;
    aiSummary: string | null;
    contact: { email?: string; phoneE164?: string; firstName?: string; lastName?: string } | null;
    updatedAt: string;
  };
  messages: Array<{
    id: string;
    channel: string;
    toIdentifier?: string | null;
    fromIdentifier?: string | null;
    subject?: string | null;
    createdAt: string;
    status: string;
  }>;
}

const FILTERS = ['ALL', 'OPEN', 'PENDING', 'RESOLVED', 'ARCHIVED'] as const;

export default function ConversationsPage({
  params,
}: {
  params: Promise<{ tenant: string; project: string }>;
}) {
  const { tenant, project } = use(params);
  const [stateFilter, setStateFilter] = useState<(typeof FILTERS)[number]>('OPEN');
  const [selected, setSelected] = useState<string | null>(null);

  const { data: projectData } = useQuery<{ project: { id: string } | null }>(PROJECT_BY_SLUG, {
    variables: { tenantId: tenant, slug: project },
  });
  const projectId = projectData?.project?.id;

  const { data, loading } = useQuery<{ conversations: ConversationSummary[] }>(CONVERSATIONS, {
    variables: { projectId, state: stateFilter === 'ALL' ? null : stateFilter, limit: 50 },
    skip: !projectId,
    pollInterval: 15_000,
  });

  const detail = useQuery<{ conversation: ConversationDetail | null }>(CONVERSATION, {
    variables: { id: selected },
    skip: !selected,
  });

  const items = data?.conversations ?? [];
  const headerName = useMemo(() => {
    const c = detail.data?.conversation?.conversation.contact;
    if (!c) return '—';
    if (c.firstName || c.lastName) return [c.firstName, c.lastName].filter(Boolean).join(' ');
    return c.email ?? c.phoneE164 ?? '—';
  }, [detail.data]);

  return (
    <div className="grid grid-cols-[360px_1fr] gap-4 h-[calc(100vh-3rem)] -m-2">
      {/* List pane */}
      <aside className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) flex flex-col overflow-hidden">
        <header className="px-4 py-3 border-b border-(--color-border) space-y-2">
          <h2 className="text-base font-semibold">Conversations</h2>
          <div className="flex flex-wrap gap-1">
            {FILTERS.map((s) => (
              <button
                type="button"
                key={s}
                onClick={() => setStateFilter(s)}
                className={cn(
                  'rounded-full px-2.5 py-0.5 text-xs font-medium border',
                  stateFilter === s
                    ? 'border-(--color-brand-600) bg-(--color-brand-600) text-white'
                    : 'border-(--color-border) hover:bg-(--color-bg-muted)',
                )}
              >
                {s}
              </button>
            ))}
          </div>
        </header>
        <div className="overflow-y-auto flex-1">
          {loading ? (
            <p className="p-4 text-sm text-(--color-fg-muted)">Loading…</p>
          ) : items.length === 0 ? (
            <p className="p-4 text-sm text-(--color-fg-muted)">
              No conversations. Inbound messages from any channel land here.
            </p>
          ) : (
            items.map((c) => (
              <button
                type="button"
                key={c.id}
                onClick={() => setSelected(c.id)}
                className={cn(
                  'w-full text-left px-4 py-3 border-b border-(--color-border) hover:bg-(--color-bg-muted) transition',
                  selected === c.id && 'bg-(--color-bg-muted)',
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-medium truncate">
                    {contactDisplay(c.contact)}
                  </span>
                  <time className="text-[11px] text-(--color-fg-muted) tabular-nums shrink-0">
                    {new Date(c.updatedAt).toLocaleDateString()}
                  </time>
                </div>
                <p className="text-xs text-(--color-fg-muted) mt-0.5 truncate">
                  {c.aiSummary ?? `${c.messageCount} message${c.messageCount === 1 ? '' : 's'}`}
                </p>
                <div className="mt-1 flex items-center gap-1">
                  <span className="rounded-full bg-(--color-bg) border border-(--color-border) px-1.5 py-0.5 text-[10px]">
                    {c.primaryChannel}
                  </span>
                  {c.participatingChannels
                    .filter((ch) => ch !== c.primaryChannel)
                    .slice(0, 2)
                    .map((ch) => (
                      <span
                        key={ch}
                        className="rounded-full bg-(--color-bg) border border-(--color-border) px-1.5 py-0.5 text-[10px]"
                      >
                        +{ch}
                      </span>
                    ))}
                </div>
              </button>
            ))
          )}
        </div>
      </aside>

      {/* Detail pane */}
      <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) flex flex-col overflow-hidden">
        {selected && detail.data?.conversation ? (
          <>
            <header className="px-5 py-3 border-b border-(--color-border) flex items-center justify-between">
              <div>
                <p className="font-semibold">{headerName}</p>
                <p className="text-xs text-(--color-fg-muted)">
                  {detail.data.conversation.conversation.primaryChannel} ·{' '}
                  {detail.data.conversation.conversation.state} ·{' '}
                  {detail.data.conversation.conversation.messageCount} messages
                </p>
              </div>
              {detail.data.conversation.conversation.aiSummary ? (
                <p className="text-xs text-(--color-fg-muted) max-w-md text-right truncate">
                  AI: {detail.data.conversation.conversation.aiSummary}
                </p>
              ) : null}
            </header>
            <div className="flex-1 overflow-y-auto px-5 py-4 space-y-3 bg-(--color-bg)">
              {detail.data.conversation.messages.map((m) => (
                <div
                  key={m.id}
                  className="rounded-lg border border-(--color-border) bg-(--color-bg-elevated) p-3"
                >
                  <div className="flex items-center justify-between gap-2 text-xs text-(--color-fg-muted)">
                    <span className="font-mono">{m.channel}</span>
                    <span>{new Date(m.createdAt).toLocaleString()}</span>
                  </div>
                  <p className="text-xs mt-1">
                    <span className="font-medium">{m.fromIdentifier ?? '—'}</span>
                    <span className="mx-1.5">→</span>
                    <span>{m.toIdentifier ?? '—'}</span>
                  </p>
                  {m.subject ? <p className="text-sm font-medium mt-1">{m.subject}</p> : null}
                  <p
                    className={cn(
                      'mt-1 text-[11px] inline-block rounded-full px-2 py-0.5',
                      m.status === 'DELIVERED' || m.status === 'READ' || m.status === 'CLICKED'
                        ? 'bg-(--color-success)/15 text-(--color-success)'
                        : m.status === 'FAILED'
                          ? 'bg-(--color-danger)/15 text-(--color-danger)'
                          : 'bg-(--color-bg-muted)',
                    )}
                  >
                    {m.status}
                  </p>
                </div>
              ))}
            </div>
          </>
        ) : (
          <div className="flex-1 grid place-items-center text-sm text-(--color-fg-muted)">
            Select a conversation to view its messages
          </div>
        )}
      </section>
    </div>
  );
}

function contactDisplay(c: ConversationSummary['contact']): string {
  if (!c) return 'Anonymous';
  if (c.firstName || c.lastName) return [c.firstName, c.lastName].filter(Boolean).join(' ');
  return c.email ?? c.phoneE164 ?? 'Anonymous';
}
