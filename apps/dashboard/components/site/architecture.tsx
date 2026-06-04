'use client';

export function Architecture() {
  return (
    <section id="architecture" className="bg-slate-950/40 border-t border-slate-900/80 py-24">
      <div className="max-w-7xl mx-auto px-6">
        <div className="grid lg:grid-cols-12 gap-12 items-center">
          <div className="lg:col-span-5 space-y-6">
            <h2 className="text-3xl font-bold tracking-tight text-white">
              Highly Available, Scalable Stack
            </h2>
            <p className="text-slate-400 leading-relaxed">
              Com0 combines low-latency Go dispatch workers with a modular NestJS control plane and Python AI models. The database uses pgvector for search capabilities alongside ClickHouse for high-throughput messaging analytics.
            </p>

            <div className="space-y-4">
              <div className="flex gap-3">
                <div className="size-6 rounded-md bg-indigo-500/10 border border-indigo-500/20 flex items-center justify-center text-xs font-mono font-bold text-indigo-400">GP</div>
                <span className="text-sm font-medium text-slate-300">GraphQL Federation (Apollo) + REST (OpenAPI 3.1)</span>
              </div>
              <div className="flex gap-3">
                <div className="size-6 rounded-md bg-violet-500/10 border border-violet-500/20 flex items-center justify-center text-xs font-mono font-bold text-violet-400">MQ</div>
                <span className="text-sm font-medium text-slate-300">Kafka event logs + Apache Pulsar replication</span>
              </div>
              <div className="flex gap-3">
                <div className="size-6 rounded-md bg-emerald-500/10 border border-emerald-500/20 flex items-center justify-center text-xs font-mono font-bold text-emerald-400">AI</div>
                <span className="text-sm font-medium text-slate-300">Stateful reasoning runs via Pydantic AI</span>
              </div>
            </div>
          </div>

          {/* Stack Architecture Table */}
          <div className="lg:col-span-7 rounded-2xl border border-slate-900 bg-slate-950 p-6 shadow-2xl">
            <h3 className="text-sm font-bold uppercase tracking-wider text-slate-400 mb-4 font-mono">Infrastructure Overview</h3>
            <div className="divide-y divide-slate-900 text-xs font-mono">
              <div className="grid grid-cols-3 py-3">
                <span className="text-slate-500">Control Plane</span>
                <span className="col-span-2 text-slate-300">NestJS 11 + Prisma 5 + Postgres 16 (Citus)</span>
              </div>
              <div className="grid grid-cols-3 py-3">
                <span className="text-slate-500">Data Plane</span>
                <span className="col-span-2 text-slate-300">Go 1.23 workers (independent per channel)</span>
              </div>
              <div className="grid grid-cols-3 py-3">
                <span className="text-slate-500">AI Engine</span>
                <span className="col-span-2 text-slate-300">FastAPI + LangGraph + Pydantic AI</span>
              </div>
              <div className="grid grid-cols-3 py-3">
                <span className="text-slate-500">Realtime</span>
                <span className="col-span-2 text-slate-300">Redis adapter + Gorilla WebSockets (Go)</span>
              </div>
              <div className="grid grid-cols-3 py-3">
                <span className="text-slate-500">Queues</span>
                <span className="col-span-2 text-slate-300">RabbitMQ + Apache Kafka + Pulsar</span>
              </div>
              <div className="grid grid-cols-3 py-3">
                <span className="text-slate-500">Analytics</span>
                <span className="col-span-2 text-slate-300">ClickHouse 24 + OpenSearch logs</span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
