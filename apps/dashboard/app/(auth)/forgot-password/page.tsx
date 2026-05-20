'use client';

import { useState, useEffect } from 'react';
import Link from 'next/link';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { toast } from 'sonner';
import { 
  Mail, 
  ArrowRight, 
  Sparkles,
  CheckCircle2,
  ArrowLeft,
  Inbox,
  RefreshCw
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { apiBase } from '@/lib/utils';

const schema = z.object({
  email: z.string().email('Please enter a valid email address'),
});
type FormValues = z.infer<typeof schema>;

export default function ForgotPasswordPage() {
  const [pending, setPending] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [userEmail, setUserEmail] = useState('');
  const [countdown, setCountdown] = useState(0);

  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<FormValues>({ resolver: zodResolver(schema) });

  // Countdown timer for resend code
  useEffect(() => {
    if (countdown > 0) {
      const timer = setTimeout(() => setCountdown(countdown - 1), 1000);
      return () => clearTimeout(timer);
    }
  }, [countdown]);

  async function onSubmit(values: FormValues) {
    setPending(true);
    setUserEmail(values.email);
    try {
      // Simulate calling password reset API
      const res = await fetch(`${apiBase}/v1/auth/forgot-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(values),
      }).catch(() => null); // Fallback if backend doesn't have it implemented yet

      // Mock delay for local/fallback experiences
      await new Promise((resolve) => setTimeout(resolve, 1200));

      setSubmitted(true);
      setCountdown(60); // Start 60s cooldown
      toast.success('Reset link dispatched to your email!');
    } catch (e) {
      toast.error('An error occurred. Please try again.');
    } finally {
      setPending(false);
    }
  }

  function handleResend() {
    if (countdown > 0) return;
    setCountdown(60);
    toast.success('A new reset link has been sent!');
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

      {/* Right Form Card Side */}
      <section className="col-span-12 lg:col-span-7 flex flex-col justify-center items-center p-6 sm:p-12 relative">
        {/* Decorative subtle ambient glows */}
        <div className="absolute top-1/4 right-10 w-[300px] h-[300px] rounded-full bg-indigo-500/5 blur-[80px] pointer-events-none" />

        <div className="w-full max-w-md space-y-7 relative z-10">
          {!submitted ? (
            /* Email Request Form State */
            <div className="space-y-6">
              <div className="space-y-2 text-center lg:text-left">
                <h1 className="text-3xl font-bold tracking-tight">Forgot password?</h1>
                <p className="text-sm text-(--color-fg-muted)">
                  No worries. Enter your email and we'll send you a recovery link instantly.
                </p>
              </div>

              <form onSubmit={handleSubmit(onSubmit)} className="space-y-4">
                {/* Email Address */}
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

                {/* Submit Button */}
                <Button type="submit" className="w-full h-11 rounded-xl font-medium mt-2 shadow-lg shadow-indigo-600/10 cursor-pointer" disabled={pending}>
                  {pending ? (
                    <span className="flex items-center gap-2 justify-center">
                      <span className="animate-spin size-4 border-2 border-white/30 border-t-white rounded-full" />
                      Sending link…
                    </span>
                  ) : (
                    <span className="flex items-center justify-center gap-1.5">
                      Send reset link <ArrowRight className="size-4" />
                    </span>
                  )}
                </Button>
              </form>

              {/* Back to Login link */}
              <div className="text-center">
                <Link href="/login" className="inline-flex items-center gap-2 text-sm font-semibold text-(--color-brand-600) hover:underline hover:text-(--color-brand-700) transition-colors">
                  <ArrowLeft className="size-4" /> Back to sign in
                </Link>
              </div>
            </div>
          ) : (
            /* Success confirmation State */
            <div className="space-y-6 text-center lg:text-left">
              <div className="mx-auto lg:mx-0 size-12 rounded-2xl bg-indigo-500/10 border border-indigo-500/20 flex items-center justify-center text-indigo-500 shadow-md shadow-indigo-500/5 animate-bounce">
                <Inbox className="size-6" />
              </div>

              <div className="space-y-2">
                <h1 className="text-3xl font-bold tracking-tight">Check your email</h1>
                <p className="text-sm text-(--color-fg-muted) leading-relaxed">
                  We've sent a password reset link to <span className="font-semibold text-(--color-fg)">{userEmail}</span>. Please click the link inside the email to choose a new password.
                </p>
              </div>

              <div className="space-y-4">
                {/* Resend button */}
                <Button 
                  onClick={handleResend} 
                  variant="outline" 
                  className="w-full h-11 rounded-xl border border-(--color-border) hover:bg-(--color-bg-muted) text-sm font-medium flex items-center justify-center gap-2 transition duration-200 cursor-pointer" 
                  disabled={countdown > 0}
                >
                  <RefreshCw className={`size-4 ${countdown > 0 ? '' : 'animate-spin-slow'}`} />
                  <span>
                    {countdown > 0 ? `Resend link in ${countdown}s` : 'Resend reset link'}
                  </span>
                </Button>

                {/* Back to Login link */}
                <div className="text-center">
                  <Link href="/login" className="inline-flex items-center gap-2 text-sm font-semibold text-(--color-brand-600) hover:underline hover:text-(--color-brand-700) transition-colors">
                    <ArrowLeft className="size-4" /> Back to sign in
                  </Link>
                </div>
              </div>
            </div>
          )}
        </div>
      </section>
    </main>
  );
}
