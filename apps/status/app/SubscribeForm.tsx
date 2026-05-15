'use client';

// Email subscribe form. Renders inline feedback after submit so the
// page stays static-cacheable everywhere except this client island.

import { useState } from 'react';

export function SubscribeForm() {
  const [email, setEmail] = useState('');
  const [status, setStatus] = useState<'idle' | 'pending' | 'sent' | 'error'>('idle');
  const [message, setMessage] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setStatus('pending');
    try {
      const apiBase = process.env.NEXT_PUBLIC_API_BASE_URL ?? '';
      const res = await fetch(`${apiBase.replace(/\/$/, '')}/v1/status/subscribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email }),
      });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).message ?? 'Failed');
      setStatus('sent');
      setMessage('Check your inbox for a confirmation link.');
      setEmail('');
    } catch (err) {
      setStatus('error');
      setMessage(err instanceof Error ? err.message : 'Subscribe failed');
    }
  }

  return (
    <form onSubmit={submit} className="flex gap-2 flex-wrap">
      <input
        type="email"
        required
        value={email}
        onChange={(e) => setEmail(e.target.value)}
        placeholder="alex@example.com"
        className="flex-1 min-w-[220px] h-10 rounded-md border border-(--color-border) bg-(--color-bg) px-3 text-sm"
      />
      <button
        type="submit"
        disabled={status === 'pending'}
        className="rounded-md bg-(--color-brand-600) text-white px-4 text-sm font-medium disabled:opacity-50"
      >
        {status === 'pending' ? 'Subscribing…' : 'Subscribe'}
      </button>
      {message ? (
        <p
          className={
            'basis-full text-xs mt-1 ' +
            (status === 'sent' ? 'text-(--color-success)' : 'text-(--color-danger)')
          }
        >
          {message}
        </p>
      ) : null}
    </form>
  );
}
