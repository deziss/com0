'use client';

import { Sparkles, ArrowUpRight } from 'lucide-react';

export function SiteFooter() {
  return (
    <footer className="border-t border-slate-900/80 bg-slate-950">
      <div className="max-w-7xl mx-auto px-6 py-12">
        <div className="grid grid-cols-2 md:grid-cols-5 gap-8 mb-12">
          <div className="space-y-4 col-span-2 md:col-span-1">
            <div className="flex items-center gap-2">
              <div className="size-7 rounded-lg bg-linear-to-tr from-indigo-600 to-violet-600 flex items-center justify-center text-white">
                <Sparkles className="size-3.5" />
              </div>
              <span className="text-base font-bold tracking-tight text-white">Com0</span>
            </div>
            <p className="text-xs text-slate-500 leading-relaxed max-w-[200px]">
              One API for every dynamic customer-engagement channel with native stateful AI agents.
            </p>
            <div className="flex items-center gap-2 pt-2">
              <span className="relative flex size-2">
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75"></span>
                <span className="relative inline-flex rounded-full size-2 bg-emerald-500"></span>
              </span>
              <span className="text-[10px] font-semibold text-emerald-400 uppercase tracking-wider">All Systems Operational</span>
            </div>
          </div>

          <div>
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-400 mb-4 font-mono">Product & Channels</h3>
            <ul className="space-y-2 text-xs text-slate-500 font-medium">
              <li><a href="#features" className="hover:text-white transition">Omnichannel Dispatch</a></li>
              <li><a href="#features" className="hover:text-white transition">Stateful AI Agents</a></li>
              <li><a href="#features" className="hover:text-white transition">Conversational IVR</a></li>
              <li><a href="http://localhost:3002" target="_blank" rel="noopener noreferrer" className="hover:text-white transition flex items-center gap-0.5 font-mono text-[10px]">DOCS SITE <ArrowUpRight className="size-3 text-indigo-400" /></a></li>
              <li><a href="http://localhost:3500" target="_blank" rel="noopener noreferrer" className="hover:text-white transition flex items-center gap-0.5 font-mono text-[10px]">GRAFANA DASHBOARD <ArrowUpRight className="size-3 text-violet-400" /></a></li>
            </ul>
          </div>

          <div>
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-400 mb-4 font-mono">Developer Tools</h3>
            <ul className="space-y-2 text-xs text-slate-500 font-medium">
              <li><a href="http://localhost:3000/graphql" target="_blank" rel="noopener noreferrer" className="hover:text-white transition flex items-center gap-0.5 font-mono text-[10px]">GRAPHQL PLAYGROUND <ArrowUpRight className="size-3" /></a></li>
              <li><a href="http://localhost:15672" target="_blank" rel="noopener noreferrer" className="hover:text-white transition flex items-center gap-0.5 font-mono text-[10px]">RABBITMQ CONSOLE <ArrowUpRight className="size-3" /></a></li>
              <li><a href="http://localhost:9001" target="_blank" rel="noopener noreferrer" className="hover:text-white transition flex items-center gap-0.5 font-mono text-[10px]">MINIO STORAGE <ArrowUpRight className="size-3" /></a></li>
              <li><a href="http://localhost:8025" target="_blank" rel="noopener noreferrer" className="hover:text-white transition flex items-center gap-0.5 font-mono text-[10px]">MAILHOG INBOX <ArrowUpRight className="size-3" /></a></li>
            </ul>
          </div>

          <div>
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-400 mb-4 font-mono">Infrastructure & Tech</h3>
            <ul className="space-y-2 text-xs text-slate-500 font-medium font-mono text-[11px]">
              <li><span className="text-slate-600">Citus Postgres 16</span></li>
              <li><span className="text-slate-600">Go Channel Dispatchers</span></li>
              <li><span className="text-slate-600">FastAPI LangGraph Core</span></li>
              <li><span className="text-slate-600">ClickHouse CDR Database</span></li>
              <li><span className="text-slate-600">Gorilla WebSockets (Go)</span></li>
            </ul>
          </div>

          <div>
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-400 mb-4 font-mono">Security & Compliance</h3>
            <ul className="space-y-2 text-xs text-slate-500 font-medium">
              <li><span className="text-slate-600">BSL/Elastic Dual License</span></li>
              <li><span className="text-slate-600">HIPAA isolated schemas</span></li>
              <li><span className="text-slate-600">Envelope Encryption (BYOK)</span></li>
              <li><span className="text-slate-600">STIR/SHAKEN validation</span></li>
              <li><span className="text-slate-600">Audit Trails & Logs</span></li>
            </ul>
          </div>
        </div>

        <div className="border-t border-slate-900 pt-8 flex flex-col sm:flex-row items-center justify-between gap-4 text-xs text-slate-500 font-mono">
          <div>
            © 2026 Com0 Inc. All rights reserved.
          </div>
          <div className="flex gap-4">
            <span>Host: us-east-1</span>
            <span>Region: Local Dev Stack</span>
          </div>
        </div>
      </div>
    </footer>
  );
}
