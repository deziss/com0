'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { toast } from 'sonner';
import { 
  Mail, 
  Lock, 
  User, 
  ArrowRight, 
  Sparkles,
  MessageSquare,
  Send,
  CheckCircle2,
  LockKeyhole
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { apiBase } from '@/lib/utils';

const schema = z.object({
  fullName: z.string().min(2, 'Name must be at least 2 characters').optional().or(z.literal('')),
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
    <main className="min-h-screen grid lg:grid-cols-12 bg-(--color-bg)">
      {/* Left Immersive Content Side - Hidden on Mobile */}
      <section className="hidden lg:flex lg:col-span-5 flex-col justify-between p-12 relative overflow-hidden bg-slate-950 border-r border-slate-900">
        {/* Glow meshes */}
        <div className="absolute top-[-20%] left-[-20%] w-[80%] h-[80%] rounded-full bg-indigo-900/20 blur-[120px] pointer-events-none" />
        <div className="absolute bottom-[-10%] right-[-10%] w-[60%] h-[60%] rounded-full bg-violet-900/10 blur-[100px] pointer-events-none" />

        {/* Logo and Tagline */}
        <div className="relative z-10 flex items-center gap-2">
          <div className="size-9 rounded-xl bg-linear-to-tr from-indigo-600 to-violet-600 flex items-center justify-center shadow-lg shadow-indigo-500/20">
            <Sparkles className="size-4.5 text-white" />
          </div>
          <span className="text-xl font-bold tracking-tight text-white">Com0</span>
        </div>

        {/* Dynamic Centerpiece: Developer Console & Active Routes */}
        <div className="relative z-10 space-y-8 my-auto">
          <div className="space-y-4">
            <h2 className="text-3xl xl:text-4xl font-semibold tracking-tight text-white leading-tight">
              One API for every dynamic channel.
            </h2>
            <p className="text-slate-400 text-base max-w-md">
              Orchestrate email, SMS, WhatsApp, voice, and push with native AI agents running directly on your pipelines.
            </p>
          </div>

          {/* Code Window Mockup */}
          <div className="rounded-xl border border-slate-800 bg-slate-900/40 backdrop-blur-md overflow-hidden shadow-2xl">
            {/* Header / Mac dots */}
            <div className="flex items-center justify-between px-4 py-3 bg-slate-900/80 border-b border-slate-800/80">
              <div className="flex gap-1.5">
                <span className="size-3 rounded-full bg-rose-500/80" />
                <span className="size-3 rounded-full bg-amber-500/80" />
                <span className="size-3 rounded-full bg-emerald-500/80" />
              </div>
              <span className="text-[11px] font-mono text-slate-500">com0-engagement-flow.ts</span>
            </div>
            
            {/* Code Body */}
            <div className="p-5 font-mono text-xs leading-relaxed text-slate-300 overflow-x-auto">
              <div>
                <span className="text-violet-400">import</span> {'{'} <span className="text-sky-300">Com0Client</span> {'}'} <span className="text-violet-400">from</span> <span className="text-emerald-400">'@com0/sdk'</span>;
              </div>
              <div className="text-slate-500 mt-1.5">// Initialize instant developer platform</div>
              <div>
                <span className="text-violet-400">const</span> <span className="text-sky-300">com0</span> = <span className="text-violet-400">new</span> <span className="text-sky-300">Com0Client</span>({'{'} <span className="text-amber-400">apiKey</span>: <span className="text-emerald-400">'cm_live_...'</span> {'}'});
              </div>
              <div className="mt-4">
                <span className="text-violet-400">await</span> <span className="text-sky-300">com0</span>.<span className="text-blue-400">dispatch</span>({'{'}
              </div>
              <div className="pl-4">
                <span className="text-amber-400">to</span>: <span className="text-emerald-400">'+1 (555) 019-2834'</span>,
              </div>
              <div className="pl-4">
                <span className="text-amber-400">channels</span>: [<span className="text-emerald-400">'whatsapp'</span>, <span className="text-emerald-400">'sms'</span>, <span className="text-emerald-400">'email'</span>],
              </div>
              <div className="pl-4">
                <span className="text-amber-400">agent</span>: <span className="text-emerald-400">'auto-responder-agent'</span>,
              </div>
              <div className="pl-4">
                <span className="text-amber-400">context</span>: {'{'} <span className="text-amber-400">sentiment</span>: <span className="text-emerald-400">'urgent'</span> {'}'}
              </div>
              <div>{'}'});</div>
            </div>
          </div>

          {/* Verification Badges */}
          <div className="flex flex-wrap gap-3">
            <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium bg-indigo-500/10 border border-indigo-500/20 text-indigo-300">
              <CheckCircle2 className="size-3.5" /> High Delivery Rates
            </span>
            <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium bg-emerald-500/10 border border-emerald-500/20 text-emerald-300">
              <CheckCircle2 className="size-3.5" /> 99.9% Uptime SLA
            </span>
          </div>
        </div>

        {/* Footer info */}
        <div className="relative z-10 text-xs text-slate-500 flex justify-between items-center">
          <span>© Com0 Inc.</span>
          <a href="#" className="hover:text-slate-400 transition">Terms & Privacy</a>
        </div>
      </section>

      {/* Right Sign Up Card Form Side */}
      <section className="col-span-12 lg:col-span-7 flex flex-col justify-center items-center p-6 sm:p-12 relative">
        {/* Decorative subtle ambient glows */}
        <div className="absolute top-1/4 right-10 w-[300px] h-[300px] rounded-full bg-indigo-500/5 blur-[80px] pointer-events-none" />

        <div className="w-full max-w-md space-y-7 relative z-10">
          {/* Header */}
          <div className="space-y-2 text-center lg:text-left">
            <h1 className="text-3xl font-bold tracking-tight">Create your account</h1>
            <p className="text-sm text-(--color-fg-muted)">
              Welcome! Join thousands of developers scaling communication natively.
            </p>
          </div>

          {/* SSO Integrations */}
          <div className="space-y-3">
            <div className="grid grid-cols-3 gap-3">
              <SsoButton provider="google" label="Google" />
              <SsoButton provider="microsoft" label="Microsoft" />
              <SsoButton provider="keycloak" label="Keycloak" />
            </div>
            
            <div className="relative flex py-2 items-center text-xs text-(--color-fg-muted)">
              <div className="flex-grow border-t border-(--color-border)" />
              <span className="flex-shrink mx-3 bg-(--color-bg) px-2">Or register with email</span>
              <div className="flex-grow border-t border-(--color-border)" />
            </div>
          </div>

          {/* Form */}
          <form onSubmit={handleSubmit(onSubmit)} className="space-y-4">
            {/* Full Name */}
            <div className="space-y-1.5">
              <label className="text-xs font-semibold uppercase tracking-wider text-(--color-fg-muted)" htmlFor="fullName">
                Full Name
              </label>
              <div className="relative group">
                <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none text-(--color-fg-muted)/60 group-focus-within:text-(--color-brand-500) transition-colors">
                  <User className="size-4.5" />
                </div>
                <input
                  id="fullName"
                  type="text"
                  placeholder="John Doe"
                  className="w-full h-11 pl-10 pr-4 rounded-xl border border-(--color-border) bg-(--color-bg-elevated) text-sm transition-all outline-hidden focus:border-(--color-brand-500) focus:ring-4 focus:ring-(--color-brand-500)/10"
                  {...register('fullName')}
                />
              </div>
              {errors.fullName ? (
                <p className="text-xs text-(--color-danger) mt-1">{errors.fullName.message}</p>
              ) : null}
            </div>

            {/* Email */}
            <div className="space-y-1.5">
              <label className="text-xs font-semibold uppercase tracking-wider text-(--color-fg-muted)" htmlFor="email">
                Email Address
              </label>
              <div className="relative group">
                <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none text-(--color-fg-muted)/60 group-focus-within:text-(--color-brand-500) transition-colors">
                  <Mail className="size-4.5" />
                </div>
                <input
                  id="email"
                  type="email"
                  placeholder="you@company.com"
                  className="w-full h-11 pl-10 pr-4 rounded-xl border border-(--color-border) bg-(--color-bg-elevated) text-sm transition-all outline-hidden focus:border-(--color-brand-500) focus:ring-4 focus:ring-(--color-brand-500)/10"
                  {...register('email')}
                />
              </div>
              {errors.email ? (
                <p className="text-xs text-(--color-danger) mt-1">{errors.email.message}</p>
              ) : null}
            </div>

            {/* Password */}
            <div className="space-y-1.5">
              <label className="text-xs font-semibold uppercase tracking-wider text-(--color-fg-muted)" htmlFor="password">
                Password
              </label>
              <div className="relative group">
                <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none text-(--color-fg-muted)/60 group-focus-within:text-(--color-brand-500) transition-colors">
                  <Lock className="size-4.5" />
                </div>
                <input
                  id="password"
                  type="password"
                  placeholder="Min. 12 characters"
                  className="w-full h-11 pl-10 pr-4 rounded-xl border border-(--color-border) bg-(--color-bg-elevated) text-sm transition-all outline-hidden focus:border-(--color-brand-500) focus:ring-4 focus:ring-(--color-brand-500)/10"
                  {...register('password')}
                />
              </div>
              {errors.password ? (
                <p className="text-xs text-(--color-danger) mt-1">{errors.password.message}</p>
              ) : (
                <p className="text-[10px] text-(--color-fg-muted) mt-1 flex items-center gap-1.5">
                  <LockKeyhole className="size-3" /> Password must be securely hashed and at least 12 characters long.
                </p>
              )}
            </div>

            {/* Submit Button */}
            <Button type="submit" className="w-full h-11 rounded-xl font-medium mt-2 shadow-lg shadow-indigo-600/10 cursor-pointer" disabled={pending}>
              {pending ? (
                <span className="flex items-center gap-2 justify-center">
                  <span className="animate-spin size-4 border-2 border-white/30 border-t-white rounded-full" />
                  Creating account…
                </span>
              ) : (
                <span className="flex items-center justify-center gap-1.5">
                  Get Started <ArrowRight className="size-4" />
                </span>
              )}
            </Button>
          </form>

          {/* Toggle link */}
          <p className="text-sm text-center text-(--color-fg-muted)">
            Already have an account?{' '}
            <Link href="/login" className="font-semibold text-(--color-brand-600) hover:underline hover:text-(--color-brand-700) transition-colors">
              Sign in
            </Link>
          </p>
        </div>
      </section>
    </main>
  );
}

function SsoButton({ provider, label }: { provider: 'google' | 'microsoft' | 'keycloak'; label: string }) {
  const href = `${apiBase.replace(/\/$/, '')}/v1/auth/sso/${provider}/start?next=${encodeURIComponent('/')}`;

  const iconSvg = provider === 'google' ? (
    <svg className="size-5" viewBox="0 0 24 24" fill="none">
      <path d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z" fill="#4285F4"/>
      <path d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" fill="#34A853"/>
      <path d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.06H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.94l2.85-2.22.81-.63z" fill="#FBBC05"/>
      <path d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52z" fill="#EA4335"/>
    </svg>
  ) : provider === 'microsoft' ? (
    <svg className="size-5" viewBox="0 0 23 23" fill="none">
      <path d="M0 0h11v11H0z" fill="#F25022"/>
      <path d="M12 0h11v11H12z" fill="#7FBA00"/>
      <path d="M0 12h11v11H0z" fill="#00A4EF"/>
      <path d="M12 12h11v11H12z" fill="#FFB900"/>
    </svg>
  ) : (
    <svg className="size-5 text-indigo-500" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
      <circle cx="12" cy="11" r="3" />
      <path d="M12 14v4" />
    </svg>
  );

  return (
    <a
      href={href}
      className="h-11 rounded-xl border border-(--color-border) bg-(--color-bg-elevated) hover:bg-(--color-bg-muted) text-sm font-medium flex items-center justify-center gap-2.5 transition duration-200 cursor-pointer shadow-sm"
    >
      {iconSvg}
      <span>{label}</span>
    </a>
  );
}
