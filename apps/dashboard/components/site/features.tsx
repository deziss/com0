'use client';

import {
  Layers,
  ShieldCheck,
  Zap,
  Cpu,
  ArrowRightLeft,
  Activity,
} from 'lucide-react';

export function Features() {
  return (
    <section id="features" className="max-w-7xl mx-auto px-6 py-24 border-t border-slate-900/80">
      <div className="text-center space-y-4 max-w-3xl mx-auto mb-16">
        <h2 className="text-3xl font-bold tracking-tight text-white sm:text-4xl">
          One platform, every channel, intelligent core.
        </h2>
        <p className="text-slate-400 text-base">
          A comprehensive API architecture engineered to let developers integrate dynamic channels and stateful AI agents in minutes.
        </p>
      </div>

      <div className="grid md:grid-cols-2 lg:grid-cols-3 gap-6">
        <FeatureCard
          icon={<Layers className="size-5.5 text-indigo-400" />}
          title="Omnichannel Dispatch API"
          desc="Deploy transactional flows across Email (Go MIME), SMS, WhatsApp, voice/IVR, RCS, push, and DMs via a unified API gateway."
        />
        <FeatureCard
          icon={<Cpu className="size-5.5 text-violet-400" />}
          title="Native AI Agents"
          desc="Stateful workflow graphs using LangGraph, routing models based on live cost/latency, and conversational IVR support out-of-the-box."
        />
        <FeatureCard
          icon={<Zap className="size-5.5 text-amber-400" />}
          title="Go Data Plane"
          desc="High-throughput channel delivery engines built in Go, ensuring lightning fast delivery and robust processing with Kafka & RabbitMQ."
        />
        <FeatureCard
          icon={<ShieldCheck className="size-5.5 text-emerald-400" />}
          title="Enterprise Security"
          desc="Envelope encryption (Fernet) for BYOK model endpoints, HIPAA isolated db schemas, and 99.9% uptime SLA contracts."
        />
        <FeatureCard
          icon={<ArrowRightLeft className="size-5.5 text-rose-400" />}
          title="Realtime Synchronization"
          desc="Full websocket streaming using NATS JetStream and Supabase realtime hooks to synchronize status indicators live."
        />
        <FeatureCard
          icon={<Activity className="size-5.5 text-sky-400" />}
          title="Analytics & Logs"
          desc="Realtime telemetry dashboard, ClickHouse-powered CDR cost charts, delivery tracing, and OpenSearch log queries."
        />
      </div>
    </section>
  );
}

function FeatureCard({ icon, title, desc }: { icon: React.ReactNode; title: string; desc: string }) {
  return (
    <div className="rounded-2xl border border-slate-900 bg-slate-950/30 backdrop-blur-md p-6 hover:-translate-y-1 hover:border-slate-800 transition duration-300 flex flex-col gap-4">
      <div className="size-11 rounded-xl bg-slate-950 border border-slate-900 flex items-center justify-center">
        {icon}
      </div>
      <div className="space-y-1">
        <h3 className="text-sm font-semibold text-white">{title}</h3>
        <p className="text-xs text-slate-400 leading-relaxed">{desc}</p>
      </div>
    </div>
  );
}
