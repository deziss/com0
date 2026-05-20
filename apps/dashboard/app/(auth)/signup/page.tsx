'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { apiBase } from '@/lib/utils';

const schema = z.object({
  fullName: z.string().optional(),
  email: z.string().email('Please enter a valid email address'),
  password: z.string().min(12, 'Password must be at least 12 characters'),
});
type FormValues = z.infer<typeof schema>;

export default function SignupPage() {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<FormValues>({ resolver: zodResolver(schema) });

  async function onSubmit(values: FormValues) {
    setPending(true);
    try {
      const payload: Record<string, string> = {
        email: values.email,
        password: values.password,
      };
      if (values.fullName && values.fullName.trim() !== '') {
        payload.fullName = values.fullName.trim();
      }

      const res = await fetch(`${apiBase}/v1/auth/signup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.message || `Signup failed (${res.status})`);
      }
      
      const data = (await res.json()) as { accessToken: string };
      sessionStorage.setItem('com0_access', data.accessToken);
      toast.success('Account created successfully!');
      router.push('/');
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setPending(false);
    }
  }

  return (
    <main className="min-h-screen grid place-items-center p-6">
      <form
        onSubmit={handleSubmit(onSubmit)}
        className="w-full max-w-sm space-y-5 rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-8 shadow-sm"
      >
        <header className="space-y-1">
          <h1 className="text-2xl font-semibold">Create your account</h1>
          <p className="text-sm text-(--color-fg-muted)">
            Get started with Com0 today.
          </p>
        </header>

        <div className="space-y-1.5">
          <label className="text-sm font-medium" htmlFor="fullName">Full Name</label>
          <input
            id="fullName"
            type="text"
            placeholder="John Doe"
            className="w-full h-10 px-3 rounded-md border border-(--color-border) bg-(--color-bg) placeholder:text-(--color-fg-muted)/50"
            {...register('fullName')}
          />
          {errors.fullName ? <p className="text-xs text-(--color-danger)">{errors.fullName.message}</p> : null}
        </div>

        <div className="space-y-1.5">
          <label className="text-sm font-medium" htmlFor="email">Email address</label>
          <input
            id="email"
            type="email"
            placeholder="you@company.com"
            className="w-full h-10 px-3 rounded-md border border-(--color-border) bg-(--color-bg) placeholder:text-(--color-fg-muted)/50"
            {...register('email')}
          />
          {errors.email ? <p className="text-xs text-(--color-danger)">{errors.email.message}</p> : null}
        </div>

        <div className="space-y-1.5">
          <label className="text-sm font-medium" htmlFor="password">Password</label>
          <input
            id="password"
            type="password"
            placeholder="Min. 12 characters"
            className="w-full h-10 px-3 rounded-md border border-(--color-border) bg-(--color-bg) placeholder:text-(--color-fg-muted)/50"
            {...register('password')}
          />
          {errors.password ? (
            <p className="text-xs text-(--color-danger)">{errors.password.message}</p>
          ) : null}
        </div>

        <Button type="submit" className="w-full" disabled={pending}>
          {pending ? 'Creating account…' : 'Create account'}
        </Button>

        <div className="relative my-2">
          <div className="absolute inset-0 flex items-center">
            <span className="w-full border-t border-(--color-border)" />
          </div>
          <div className="relative flex justify-center text-xs">
            <span className="bg-(--color-bg-elevated) px-2 text-(--color-fg-muted)">or</span>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-2">
          <SsoButton provider="google" label="Google" />
          <SsoButton provider="microsoft" label="Microsoft" />
        </div>

        <p className="text-sm text-center text-(--color-fg-muted)">
          Already have an account?{' '}
          <Link href="/login" className="text-(--color-brand-600) hover:underline">
            Sign in
          </Link>
        </p>
      </form>
    </main>
  );
}

function SsoButton({ provider, label }: { provider: 'google' | 'microsoft'; label: string }) {
  const apiBase =
    (typeof window !== 'undefined' && (window as { __COM0_API__?: string }).__COM0_API__) ||
    process.env.NEXT_PUBLIC_API_BASE_URL ||
    'http://localhost:3000';
  const href = `${apiBase.replace(/\/$/, '')}/v1/auth/sso/${provider}/start?next=${encodeURIComponent('/')}`;
  return (
    <a
      href={href}
      className="h-10 rounded-md border border-(--color-border) bg-(--color-bg) hover:bg-(--color-bg-muted) text-sm font-medium grid place-items-center transition"
    >
      Sign up with {label}
    </a>
  );
}
