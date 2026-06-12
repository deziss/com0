'use client';

import { use, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation } from '@tanstack/react-query';
import { useQuery as useApolloQuery } from '@apollo/client';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input, Label } from '@/components/ui/input';
import {
  channelOptions,
  composeSchema,
  toApiPayload,
  type ComposeFormValues,
  type ChannelOption,
} from '@/components/compose/schema';
import {
  EmailFields,
  PushFields,
  SmsFields,
  WhatsAppFields,
} from '@/components/compose/channel-fields';
import { api, Com0Error } from '@/lib/api/client';
import { PROJECT_BY_SLUG } from '@/lib/gql/queries';

interface SendResponse {
  id: string;
  status: string;
}

export default function ComposePage({
  params,
}: {
  params: Promise<{ tenant: string; project: string }>;
}) {
  const { tenant, project } = use(params);
  const router = useRouter();

  const { data: projectData, loading: projectLoading, error } = useApolloQuery<{
    project: { id: string; slug: string; name: string; env: string } | null;
  }>(PROJECT_BY_SLUG, { variables: { tenantId: tenant, slug: project } });
  const projectId = projectData?.project?.id;

  const [idempotencyKey, setIdempotencyKey] = useState(() =>
    typeof crypto !== 'undefined' ? crypto.randomUUID() : `idem_${Date.now()}`,
  );

  const {
    register,
    handleSubmit,
    watch,
    control,
    formState: { errors, isSubmitting },
    reset,
  } = useForm<ComposeFormValues>({
    resolver: zodResolver(composeSchema),
    defaultValues: { channel: 'SMS', to: '' },
  });

  const channel = watch('channel') as ChannelOption;

  const send = useMutation({
    mutationFn: (values: ComposeFormValues) => {
      if (!projectId) {
        throw new Error('Project ID not resolved yet');
      }
      return api<SendResponse>({
        method: 'POST',
        path: `/v1/tenants/${tenant}/projects/${projectId}/messages`,
        body: toApiPayload(values),
        idempotencyKey,
      });
    },
    onSuccess: (m) => {
      toast.success(`Message ${m.id} queued`);
      reset({ channel, to: '' });
      setIdempotencyKey(typeof crypto !== 'undefined' ? crypto.randomUUID() : `idem_${Date.now()}`);
    },
    onError: (err) => {
      const message = err instanceof Com0Error ? err.message : (err as Error).message;
      toast.error(message);
    },
  });

  if (projectLoading) {
    return (
      <div className="flex h-[50vh] items-center justify-center">
        <div className="flex items-center gap-2 text-(--color-fg-muted)">
          <span className="size-4 rounded-full border-2 border-(--color-brand-500) border-t-transparent animate-spin"></span>
          <span>Loading compose interface…</span>
        </div>
      </div>
    );
  }

  if (error || (!projectLoading && !projectData?.project)) {
    return (
      <div className="flex h-[50vh] flex-col items-center justify-center space-y-4 text-center">
        <h2 className="text-xl font-semibold">Project not loaded</h2>
        <p className="text-sm text-(--color-fg-muted) max-w-md">
          {error 
            ? `Error loading project: ${error.message}`
            : `The project "${project}" could not be found or you don't have access.`}
        </p>
        <Button variant="outline" onClick={() => router.push('/')}>
          Return to Dashboard
        </Button>
      </div>
    );
  }

  return (
    <div className="space-y-6 max-w-3xl">
      <header className="flex items-end justify-between">
        <div>
          <h1 className="text-2xl font-semibold">Compose</h1>
          <p className="text-sm text-(--color-fg-muted)">
            Send a one-off message in <code>{project}</code> · {tenant}
          </p>
        </div>
        <a
          href={`/${tenant}/${project}/compose/bulk`}
          className="text-sm text-(--color-brand-600) hover:underline"
        >
          Bulk send (CSV) →
        </a>
      </header>

      <form onSubmit={handleSubmit((v) => send.mutate(v))} className="space-y-6">
        <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-5 space-y-4">
          <div className="grid grid-cols-2 gap-4">
            <div>
              <Label htmlFor="channel">Channel</Label>
              <select
                id="channel"
                {...register('channel')}
                className="h-10 w-full rounded-md border border-(--color-border) bg-(--color-bg) px-3 text-sm"
              >
                {channelOptions.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <Label htmlFor="to" hint={recipientHint(channel)}>To</Label>
              <Input id="to" placeholder={recipientPlaceholder(channel)} {...register('to')} />
              {errors.to ? <p className="text-xs text-(--color-danger) mt-1">{errors.to.message}</p> : null}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div>
              <Label htmlFor="from" hint="Optional. Defaults to project's primary sender identity.">From</Label>
              <Input id="from" placeholder={fromPlaceholder(channel)} {...register('from')} />
            </div>
            <div>
              <Label htmlFor="scheduledFor" hint="Leave blank to send immediately.">
                Schedule (ISO-8601)
              </Label>
              <Input id="scheduledFor" placeholder="2026-12-31T18:00:00Z" {...register('scheduledFor')} />
            </div>
          </div>
        </section>

        <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-5">
          {channel === 'EMAIL' ? <EmailFields register={register} control={control} errors={errors} /> : null}
          {channel === 'SMS' ? <SmsFields register={register} control={control} errors={errors} /> : null}
          {channel === 'WHATSAPP' ? <WhatsAppFields register={register} control={control} errors={errors} /> : null}
          {channel === 'PUSH' ? <PushFields register={register} control={control} errors={errors} /> : null}
        </section>

        <footer className="flex items-center justify-between">
          <p className="text-xs text-(--color-fg-muted) font-mono">
            Idempotency-Key: <span className="text-(--color-fg)">{idempotencyKey.slice(0, 18)}…</span>
          </p>
          <Button type="submit" disabled={isSubmitting || send.isPending || !projectId}>
            {send.isPending ? 'Sending…' : 'Send'}
          </Button>
        </footer>
      </form>
    </div>
  );
}

function recipientHint(c: ChannelOption): string {
  if (c === 'EMAIL') return 'recipient@example.com';
  if (c === 'PUSH') return 'Device token or contact ID.';
  return 'E.164 phone number, e.g. +15555550123';
}

function recipientPlaceholder(c: ChannelOption): string {
  if (c === 'EMAIL') return 'alex@example.com';
  if (c === 'PUSH') return 'fcm-token-or-contact-id';
  return '+15555550123';
}

function fromPlaceholder(c: ChannelOption): string {
  if (c === 'EMAIL') return 'no-reply@your-domain.com';
  if (c === 'PUSH') return '(uses default app/bundle)';
  return '+15555550100';
}
