'use client';

import { use, useState } from 'react';
import { useQuery } from '@apollo/client';
import { gql } from '@apollo/client';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { MessageRow, type MessageSummary } from '@/components/messaging/message-row';
import { PROJECT_BY_SLUG } from '@/lib/gql/queries';

const MESSAGES = gql`
  query Messages($projectId: String!, $limit: Int!, $cursor: String, $channel: ChannelKind) {
    messages(projectId: $projectId, limit: $limit, cursor: $cursor, channel: $channel) {
      items { id channel status toIdentifier subject createdAt }
      pageInfo { hasMore nextCursor }
    }
  }
`;

interface MessagesQuery {
  messages: { items: MessageSummary[]; pageInfo: { hasMore: boolean; nextCursor?: string } };
}

const CHANNEL_FILTERS = ['ALL', 'EMAIL', 'SMS', 'WHATSAPP', 'PUSH', 'VOICE'] as const;

export default function MessagesPage({
  params,
}: {
  params: Promise<{ tenant: string; project: string }>;
}) {
  const { tenant, project } = use(params);
  const [channel, setChannel] = useState<(typeof CHANNEL_FILTERS)[number]>('ALL');
  const [search, setSearch] = useState('');

  const { data: projectData } = useQuery<{ project: { id: string } | null }>(PROJECT_BY_SLUG, {
    variables: { tenantId: tenant, slug: project },
  });
  const projectId = projectData?.project?.id;

  const { data, loading, fetchMore, refetch } = useQuery<MessagesQuery>(MESSAGES, {
    variables: { projectId, limit: 50, channel: channel === 'ALL' ? null : channel },
    skip: !projectId,
  });

  const filtered = (data?.messages.items ?? []).filter((m) =>
    search ? (m.toIdentifier ?? '').toLowerCase().includes(search.toLowerCase()) : true,
  );

  return (
    <div className="space-y-4">
      <header className="flex items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Messages</h1>
          <p className="text-sm text-(--color-fg-muted)">
            All outbound + inbound messages for this project.
          </p>
        </div>
        <Button variant="outline" onClick={() => refetch()}>Refresh</Button>
      </header>

      <div className="flex gap-2 flex-wrap">
        {CHANNEL_FILTERS.map((c) => (
          <button
            type="button"
            key={c}
            onClick={() => setChannel(c)}
            className={
              'rounded-full px-3 py-1 text-xs font-medium border transition ' +
              (channel === c
                ? 'border-(--color-brand-600) bg-(--color-brand-600) text-white'
                : 'border-(--color-border) hover:bg-(--color-bg-muted)')
            }
          >
            {c}
          </button>
        ))}
        <Input
          className="ml-auto max-w-xs"
          placeholder="Filter by recipient…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </div>

      <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) px-4">
        {loading && !data ? (
          <p className="py-6 text-sm text-(--color-fg-muted)">Loading…</p>
        ) : filtered.length === 0 ? (
          <p className="py-6 text-sm text-(--color-fg-muted)">No messages match.</p>
        ) : (
          filtered.map((m) => <MessageRow key={m.id} message={m} />)
        )}
      </section>

      {data?.messages.pageInfo.hasMore ? (
        <div className="flex justify-center">
          <Button
            variant="outline"
            onClick={() =>
              fetchMore({
                variables: {
                  cursor: data.messages.pageInfo.nextCursor,
                },
                updateQuery: (prev, { fetchMoreResult }) => ({
                  messages: {
                    items: [...prev.messages.items, ...fetchMoreResult.messages.items],
                    pageInfo: fetchMoreResult.messages.pageInfo,
                  },
                }),
              })
            }
          >
            Load more
          </Button>
        </div>
      ) : null}
    </div>
  );
}
