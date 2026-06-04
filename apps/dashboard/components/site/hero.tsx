'use client';

import { useState } from 'react';
import Link from 'next/link';
import {
  Sparkles,
  ArrowRight,
  ArrowUpRight,
  Rocket,
  CheckCircle2,
  Workflow,
} from 'lucide-react';
import type { Tenant, Project } from './types';

interface HeroProps {
  isClient: boolean;
  token: string | null;
  tenants: Tenant[];
  projectsByTenant: Record<string, Project[]>;
  selectedTenant: Tenant | null;
  selectedProject: Project | null;
  dashboardUrl: string | null;
  setSelectedTenant: (tenant: Tenant | null) => void;
  setSelectedProject: (project: Project | null) => void;
  setDashboardUrl: (url: string | null) => void;
}

export function Hero({
  isClient,
  token,
  tenants,
  projectsByTenant,
  selectedTenant,
  selectedProject,
  dashboardUrl,
  setSelectedTenant,
  setSelectedProject,
  setDashboardUrl,
}: HeroProps) {
  const [activeTab, setActiveTab] = useState<'typescript' | 'curl' | 'go'>('typescript');

  return (
    <section className="max-w-7xl mx-auto px-6 pt-20 pb-24 text-center lg:text-left grid lg:grid-cols-12 gap-12 items-center">
      <div className="lg:col-span-7 space-y-8">
        <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-indigo-500/10 border border-indigo-500/20 text-indigo-300">
          <Sparkles className="size-3.5" /> Phase 3 AI Plane Feature-Complete
        </div>
        <h1 className="text-4xl sm:text-5xl lg:text-6xl font-bold tracking-tight text-white leading-tight">
          Universal Enterprise <br className="hidden sm:inline" />
          <span className="text-transparent bg-clip-text bg-linear-to-r from-indigo-400 via-violet-400 to-fuchsia-400">
            Comms & AI Platform
          </span>
        </h1>
        <p className="text-lg text-slate-400 max-w-2xl leading-relaxed mx-auto lg:mx-0">
          Orchestrate Email, SMS, WhatsApp, RCS, voice/IVR, push, in-app chat, and social DMs natively with built-in stateful AI agents. Highly modular, multi-tenant workspace architecture built for scale.
        </p>

        {isClient && token ? (
          <div className="p-6 rounded-2xl border border-slate-900 bg-slate-950/40 backdrop-blur-md max-w-lg space-y-4 text-left">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Workflow className="size-4 text-indigo-400 animate-pulse" />
                <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400">Launch Workspace</span>
              </div>
              {selectedProject && (
                <span className="text-[9px] uppercase font-mono px-1.5 py-0.5 rounded-md bg-indigo-500/10 text-indigo-300 border border-indigo-500/20">
                  {selectedProject.env} Environment
                </span>
              )}
            </div>

            <div className="grid grid-cols-2 gap-4">
              {/* Organization Selector */}
              <div className="space-y-1.5">
                <label className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Organization</label>
                <div className="relative">
                  <select
                    value={selectedTenant?.id || ''}
                    onChange={(e) => {
                      const t = tenants.find((item) => item.id === e.target.value);
                      if (t) {
                        setSelectedTenant(t);
                        const tProjects = projectsByTenant[t.id] || [];
                        if (tProjects.length > 0) {
                          setSelectedProject(tProjects[0]);
                          setDashboardUrl(`/${t.slug}/${tProjects[0].slug}/overview`);
                        } else {
                          setSelectedProject(null);
                          setDashboardUrl(null);
                        }
                      }
                    }}
                    className="w-full h-10 px-3 py-1.5 rounded-xl border border-slate-800 bg-slate-950 text-xs font-medium text-slate-300 outline-hidden focus:border-indigo-500 transition appearance-none cursor-pointer"
                  >
                    {tenants.map((t) => (
                      <option key={t.id} value={t.id} className="bg-slate-950">
                        {t.name}
                      </option>
                    ))}
                  </select>
                  <span className="absolute right-3 top-3 text-slate-500 text-[9px] pointer-events-none">▼</span>
                </div>
              </div>

              {/* Project Selector */}
              <div className="space-y-1.5">
                <label className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Project</label>
                <div className="relative">
                  <select
                    value={selectedProject?.id || ''}
                    onChange={(e) => {
                      if (selectedTenant) {
                        const pList = projectsByTenant[selectedTenant.id] || [];
                        const p = pList.find((item) => item.id === e.target.value);
                        if (p) {
                          setSelectedProject(p);
                          setDashboardUrl(`/${selectedTenant.slug}/${p.slug}/overview`);
                        }
                      }
                    }}
                    className="w-full h-10 px-3 py-1.5 rounded-xl border border-slate-800 bg-slate-950 text-xs font-medium text-slate-300 outline-hidden focus:border-indigo-500 transition appearance-none cursor-pointer"
                    disabled={!selectedTenant || !(projectsByTenant[selectedTenant.id]?.length > 0)}
                  >
                    {selectedTenant && projectsByTenant[selectedTenant.id]?.length > 0 ? (
                      projectsByTenant[selectedTenant.id].map((p) => (
                        <option key={p.id} value={p.id} className="bg-slate-950">
                          {p.name}
                        </option>
                      ))
                    ) : (
                      <option className="bg-slate-950">No projects</option>
                    )}
                  </select>
                  <span className="absolute right-3 top-3 text-slate-500 text-[9px] pointer-events-none">▼</span>
                </div>
              </div>
            </div>

            <div className="flex gap-3 pt-2">
              {dashboardUrl ? (
                <Link
                  href={dashboardUrl}
                  className="flex-grow h-11 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-medium text-sm transition shadow-lg shadow-indigo-600/20 flex items-center justify-center gap-1.5"
                >
                  Go to Dashboard <ArrowRight className="size-4.5" />
                </Link>
              ) : (
                <a
                  href="#bootstrap-workspace"
                  className="flex-grow h-11 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-medium text-sm transition shadow-lg shadow-indigo-600/20 flex items-center justify-center gap-1.5"
                >
                  Bootstrap Workspace <Rocket className="size-4.5" />
                </a>
              )}
              <a
                href="http://localhost:3002"
                target="_blank"
                rel="noopener noreferrer"
                className="px-4 h-11 rounded-xl border border-slate-800 hover:bg-slate-900 text-slate-300 hover:text-white font-medium text-sm transition flex items-center justify-center gap-1.5"
              >
                Read Docs <ArrowUpRight className="size-4" />
              </a>
            </div>
          </div>
        ) : (
          <div className="flex flex-wrap gap-4 justify-center lg:justify-start">
            <Link
              href="/signup"
              className="px-6 py-3.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-medium transition shadow-lg shadow-indigo-600/20 flex items-center gap-1.5"
            >
              Get Started Free <ArrowRight className="size-5" />
            </Link>
            <a
              href="http://localhost:3002"
              target="_blank"
              rel="noopener noreferrer"
              className="px-6 py-3.5 rounded-xl border border-slate-800 hover:bg-slate-900 text-slate-300 hover:text-white font-medium transition flex items-center gap-1.5"
            >
              Read Docs <ArrowUpRight className="size-4.5" />
            </a>
          </div>
        )}

        <div className="flex flex-wrap gap-6 items-center justify-center lg:justify-start text-xs text-slate-500 pt-4">
          <span className="flex items-center gap-1.5"><CheckCircle2 className="size-4 text-emerald-500" /> High-Throughput Delivery</span>
          <span className="flex items-center gap-1.5"><CheckCircle2 className="size-4 text-emerald-500" /> 99.9% Uptime SLA</span>
          <span className="flex items-center gap-1.5"><CheckCircle2 className="size-4 text-emerald-500" /> HIPAA isolated schemas</span>
        </div>
      </div>

      {/* Interactive Code Window / Terminal Mockup */}
      <div className="lg:col-span-5 relative w-full">
        <div className="absolute inset-0 rounded-2xl bg-indigo-500/5 blur-[50px] pointer-events-none" />
        <div className="rounded-2xl border border-slate-900 bg-slate-950/40 backdrop-blur-md overflow-hidden shadow-2xl relative z-10">
          {/* Top controls bar */}
          <div className="flex items-center justify-between px-4 py-3 bg-slate-950/80 border-b border-slate-900">
            <div className="flex gap-1.5">
              <span className="size-3 rounded-full bg-rose-500/80" />
              <span className="size-3 rounded-full bg-amber-500/80" />
              <span className="size-3 rounded-full bg-emerald-500/80" />
            </div>
            <div className="flex bg-slate-900 rounded-lg p-0.5 text-[11px] font-mono">
              <button
                onClick={() => setActiveTab('typescript')}
                className={`px-2 py-0.5 rounded-md transition ${activeTab === 'typescript' ? 'bg-indigo-600 text-white' : 'text-slate-500 hover:text-slate-300'}`}
              >
                TS
              </button>
              <button
                onClick={() => setActiveTab('go')}
                className={`px-2 py-0.5 rounded-md transition ${activeTab === 'go' ? 'bg-indigo-600 text-white' : 'text-slate-500 hover:text-slate-300'}`}
              >
                Go
              </button>
              <button
                onClick={() => setActiveTab('curl')}
                className={`px-2 py-0.5 rounded-md transition ${activeTab === 'curl' ? 'bg-indigo-600 text-white' : 'text-slate-500 hover:text-slate-300'}`}
              >
                cURL
              </button>
            </div>
          </div>

          {/* Code window contents */}
          <div className="p-6 font-mono text-xs leading-relaxed text-slate-300 overflow-x-auto min-h-[220px]">
            {activeTab === 'typescript' && (
              <div className="animate-fade-in">
                <div>
                  <span className="text-violet-400">import</span> {'{'} <span className="text-sky-300">Com0Client</span> {'}'} <span className="text-violet-400">from</span> <span className="text-emerald-400">'@com0/sdk'</span>;
                </div>
                <div className="text-slate-500 mt-2">// Initialize multi-channel AI client</div>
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
            )}
            {activeTab === 'go' && (
              <div className="animate-fade-in">
                <div>
                  <span className="text-violet-400">package</span> <span className="text-slate-200">main</span>
                </div>
                <div className="mt-2">
                  <span className="text-violet-400">import</span> (
                </div>
                <div className="pl-4">
                  <span className="text-emerald-400">"context"</span>
                </div>
                <div className="pl-4">
                  <span className="text-emerald-400">"github.com/com0/com0-go"</span>
                </div>
                <div>)</div>
                <div className="mt-3">
                  <span className="text-violet-400">func</span> <span className="text-blue-400">main</span>() {'{'}
                </div>
                <div className="pl-4 text-slate-400">
                  client := com0.<span className="text-blue-400">NewClient</span>(<span className="text-emerald-400">"cm_live_..."</span>)
                </div>
                <div className="pl-4 text-slate-400 mt-2">
                  _ = client.<span className="text-blue-400">Dispatch</span>(context.<span className="text-blue-400">Background</span>(), &com0.DispatchOpts{'{'}
                </div>
                <div className="pl-8 text-slate-400">
                  To: <span className="text-emerald-400">"+1 (555) 019-2834"</span>,
                </div>
                <div className="pl-8 text-slate-400">
                  Channels: []string{'{'}<span className="text-emerald-400">"whatsapp"</span>, <span className="text-emerald-400">"sms"</span>, <span className="text-emerald-400">"email"</span>{'}'},
                </div>
                <div className="pl-8 text-slate-400">
                  Agent: <span className="text-emerald-400">"auto-responder"</span>,
                </div>
                <div className="pl-4">{'}'})</div>
                <div>{'}'}</div>
              </div>
            )}
            {activeTab === 'curl' && (
              <div className="animate-fade-in">
                <span className="text-violet-400">curl</span> -X POST https://api.com0.com/v1/dispatch \
                <div className="pl-4">
                  -H <span className="text-emerald-400">"Authorization: Bearer cm_live_..."</span> \
                </div>
                <div className="pl-4">
                  -H <span className="text-emerald-400">"Content-Type: application/json"</span> \
                </div>
                <div className="pl-4">
                  -d <span className="text-amber-400">{"'{"}</span>
                </div>
                <div className="pl-8">
                  <span className="text-indigo-400">"to"</span>: <span className="text-emerald-400">"+1 (555) 019-2834"</span>,
                </div>
                <div className="pl-8">
                  <span className="text-indigo-400">"channels"</span>: [<span className="text-emerald-400">"whatsapp"</span>, <span className="text-emerald-400">"sms"</span>, <span className="text-emerald-400">"email"</span>],
                </div>
                <div className="pl-8">
                  <span className="text-indigo-400">"agent"</span>: <span className="text-emerald-400">"auto-responder-agent"</span>
                </div>
                <div className="pl-4">
                  <span className="text-amber-400">{"}'"}</span>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
