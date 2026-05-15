'use client';

// Hosted preference center — recipients land here from email
// "Manage preferences" links and SMS opt-out confirmations.
// Public page (no dashboard auth); identity proof is the signed
// `?token=…` query param issued by the dispatcher.

import { Suspense, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';

interface ContactState {
  id: string;
  emailMasked: string | null;
  phoneMasked: string | null;
  consentEmail: boolean;
  consentSms: boolean;
  consentWhatsapp: boolean;
  consentPush: boolean;
  consentVoice: boolean;
}

interface PreferencePayload {
  project: { name: string; slug: string; branding: Record<string, unknown> | null };
  contact: ContactState;
  expiresAt: string;
}

const CHANNELS: { key: keyof ContactState; label: string; description: string; channel: string }[] = [
  { key: 'consentEmail', label: 'Email', channel: 'EMAIL', description: 'Account, transactional, and marketing emails.' },
  { key: 'consentSms', label: 'SMS', channel: 'SMS', description: 'Text messages for receipts, alerts, and promotions.' },
  { key: 'consentWhatsapp', label: 'WhatsApp', channel: 'WHATSAPP', description: 'WhatsApp business messages.' },
  { key: 'consentPush', label: 'Push notifications', channel: 'PUSH', description: 'Mobile + web push.' },
  { key: 'consentVoice', label: 'Voice calls', channel: 'VOICE', description: 'Outbound calls including IVR.' },
];

export default function PreferenceCenterPage() {
  return (
    <Suspense fallback={<p className="text-sm text-(--color-fg-muted)">Loading…</p>}>
      <PreferenceCenter />
    </Suspense>
  );
}

function PreferenceCenter() {
  const params = useSearchParams();
  const token = params.get('token');
  const [state, setState] = useState<PreferencePayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [reason, setReason] = useState('');

  useEffect(() => {
    if (!token) {
      setError('Missing preference token. Please use the link sent to you.');
      return;
    }
    const url = `${process.env.NEXT_PUBLIC_API_URL ?? '/api/proxy'}/v1/preferences?token=${encodeURIComponent(token)}`;
    fetch(url)
      .then(async (r) => {
        if (!r.ok) throw new Error((await r.json().catch(() => ({}))).message ?? 'Failed to load preferences');
        return r.json();
      })
      .then((data: PreferencePayload) => setState(data))
      .catch((err: Error) => setError(err.message));
  }, [token]);

  const onToggle = (key: keyof ContactState, value: boolean) => {
    if (!state) return;
    setState({ ...state, contact: { ...state.contact, [key]: value } });
    setSaved(false);
  };

  const save = async () => {
    if (!state || !token) return;
    setSaving(true);
    try {
      const url = `${process.env.NEXT_PUBLIC_API_URL ?? '/api/proxy'}/v1/preferences`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token,
          consentEmail: state.contact.consentEmail,
          consentSms: state.contact.consentSms,
          consentWhatsapp: state.contact.consentWhatsapp,
          consentPush: state.contact.consentPush,
          consentVoice: state.contact.consentVoice,
          optOutReason: reason || undefined,
        }),
      });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).message ?? 'Save failed');
      setSaved(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Save failed');
    } finally {
      setSaving(false);
    }
  };

  const optOutAll = () => {
    if (!state) return;
    setState({
      ...state,
      contact: {
        ...state.contact,
        consentEmail: false,
        consentSms: false,
        consentWhatsapp: false,
        consentPush: false,
        consentVoice: false,
      },
    });
    setSaved(false);
  };

  if (error && !state) {
    return (
      <main className="min-h-screen grid place-items-center px-4">
        <div className="max-w-md text-center space-y-2">
          <h1 className="text-xl font-semibold">Link expired</h1>
          <p className="text-sm text-(--color-fg-muted)">{error}</p>
          <p className="text-xs text-(--color-fg-muted)">
            Email{' '}
            <a className="underline" href="mailto:privacy@com0.dev">privacy@com0.dev</a> if you'd
            like a fresh link.
          </p>
        </div>
      </main>
    );
  }

  if (!state) {
    return (
      <main className="min-h-screen grid place-items-center px-4">
        <p className="text-sm text-(--color-fg-muted)">Loading your preferences…</p>
      </main>
    );
  }

  const recipient = state.contact.emailMasked ?? state.contact.phoneMasked ?? 'this account';

  return (
    <main className="min-h-screen px-4 py-12 bg-(--color-bg)">
      <div className="max-w-2xl mx-auto space-y-6">
        <header className="space-y-1">
          <p className="text-xs uppercase tracking-wider text-(--color-fg-muted)">{state.project.name}</p>
          <h1 className="text-2xl font-semibold">Communication preferences</h1>
          <p className="text-sm text-(--color-fg-muted)">
            Choose how <span className="text-(--color-fg)">{state.project.name}</span> can contact{' '}
            <span className="font-mono">{recipient}</span>. Changes apply immediately.
          </p>
        </header>

        <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) divide-y divide-(--color-border)">
          {CHANNELS.map((c) => (
            <label key={c.key} className="px-5 py-4 flex items-center gap-4 cursor-pointer">
              <input
                type="checkbox"
                checked={Boolean(state.contact[c.key])}
                onChange={(e) => onToggle(c.key, e.target.checked)}
                className="size-5"
              />
              <div className="flex-1">
                <p className="text-sm font-medium">{c.label}</p>
                <p className="text-xs text-(--color-fg-muted)">{c.description}</p>
              </div>
            </label>
          ))}
        </section>

        <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-5 space-y-3">
          <h2 className="text-sm font-semibold">Tell us why (optional)</h2>
          <p className="text-xs text-(--color-fg-muted)">
            Helps us improve. Not shared.
          </p>
          <textarea
            rows={3}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="Too many messages, not relevant, never signed up…"
            className="w-full rounded-md border border-(--color-border) bg-(--color-bg) p-2 text-sm"
          />
        </section>

        <div className="flex items-center justify-between gap-3 flex-wrap">
          <button
            type="button"
            onClick={optOutAll}
            className="text-sm text-(--color-danger) hover:underline"
          >
            Unsubscribe from everything
          </button>
          <div className="flex items-center gap-3">
            {saved ? (
              <span className="text-xs text-(--color-success)">Saved.</span>
            ) : null}
            <button
              type="button"
              onClick={save}
              disabled={saving}
              className="rounded-md bg-(--color-brand-600) text-white px-4 py-2 text-sm font-medium disabled:opacity-50"
            >
              {saving ? 'Saving…' : 'Save preferences'}
            </button>
          </div>
        </div>

        <footer className="pt-8 text-center text-xs text-(--color-fg-muted)">
          This link expires {new Date(state.expiresAt).toLocaleDateString()}.
        </footer>
      </div>
    </main>
  );
}
