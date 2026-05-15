import Link from 'next/link';

export default function HomePage() {
  return (
    <main className="min-h-screen flex flex-col items-center justify-center gap-8 p-8">
      <div className="text-center space-y-3">
        <h1 className="text-5xl font-bold tracking-tight">Com0</h1>
        <p className="text-lg text-(--color-fg-muted) max-w-xl">
          One API for every customer-engagement channel — email, SMS, WhatsApp, voice, push,
          chat, and social — with native AI agents.
        </p>
      </div>
      <div className="flex gap-3">
        <Link
          href="/login"
          className="rounded-md bg-(--color-brand-600) text-white px-5 py-2.5 font-medium hover:bg-(--color-brand-700) transition"
        >
          Sign in
        </Link>
        <Link
          href="/signup"
          className="rounded-md border border-(--color-border) px-5 py-2.5 font-medium hover:bg-(--color-bg-muted) transition"
        >
          Create account
        </Link>
      </div>
    </main>
  );
}
