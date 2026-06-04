'use client';

import Link from 'next/link';
import {
  Sparkles,
  Layers,
  ArrowRight,
  ArrowUpRight,
  LogOut,
  Building,
  Rocket,
} from 'lucide-react';
import type { Tenant, Project } from './types';

interface SiteHeaderProps {
  isClient: boolean;
  token: string | null;
  tenants: Tenant[];
  projectsByTenant: Record<string, Project[]>;
  selectedTenant: Tenant | null;
  selectedProject: Project | null;
  loadingDashboard: boolean;
  dashboardUrl: string | null;
  isHeaderSwitcherOpen: boolean;
  setIsHeaderSwitcherOpen: (open: boolean) => void;
  onSelectWorkspace: (tenant: Tenant, project: Project) => void;
  onSignOut: () => void;
}

export function SiteHeader({
  isClient,
  token,
  tenants,
  projectsByTenant,
  selectedTenant,
  selectedProject,
  loadingDashboard,
  dashboardUrl,
  isHeaderSwitcherOpen,
  setIsHeaderSwitcherOpen,
  onSelectWorkspace,
  onSignOut,
}: SiteHeaderProps) {
  return (
    <header className="sticky top-0 z-50 w-full border-b border-slate-900/80 bg-slate-950/80 backdrop-blur-md">
      <div className="max-w-7xl mx-auto px-6 h-16 flex items-center justify-between">
        <div className="flex items-center gap-6">
          <Link href="/" className="flex items-center gap-2.5 group">
            <div className="size-9 rounded-xl bg-linear-to-tr from-indigo-600 to-violet-600 flex items-center justify-center shadow-lg shadow-indigo-500/20 group-hover:scale-105 transition">
              <Sparkles className="size-4.5 text-white" />
            </div>
            <span className="text-xl font-bold tracking-tight text-white">Com0</span>
          </Link>
          <nav className="hidden md:flex items-center gap-6 text-sm font-medium text-slate-400">
            <a href="#features" className="hover:text-white transition">Features</a>
            <a href="#code" className="hover:text-white transition">Developer API</a>
            <a href="#architecture" className="hover:text-white transition">Architecture</a>
            <a href="http://localhost:3002" target="_blank" rel="noopener noreferrer" className="hover:text-white transition flex items-center gap-0.5">
              Docs <ArrowUpRight className="size-3" />
            </a>
          </nav>
        </div>

        <div className="flex items-center gap-4">
          {isClient && (
            <>
              {token ? (
                <>
                  {/* Header Workspace Switcher */}
                  {tenants.length > 0 && selectedTenant && selectedProject && (
                    <div className="relative">
                      <button
                        onClick={() => setIsHeaderSwitcherOpen(!isHeaderSwitcherOpen)}
                        className="inline-flex items-center gap-2 px-3 py-2 rounded-xl border border-slate-800 bg-slate-950/60 hover:bg-slate-900 text-xs font-semibold text-slate-300 hover:text-white transition duration-200"
                      >
                        <Building className="size-3.5 text-indigo-400" />
                        <span className="max-w-[80px] truncate">{selectedTenant.name}</span>
                        <span className="text-slate-600">/</span>
                        <Layers className="size-3.5 text-violet-400" />
                        <span className="max-w-[80px] truncate">{selectedProject.name}</span>
                        <span className="text-[9px] uppercase font-mono px-1 rounded-sm bg-slate-900 text-slate-500 border border-slate-800">
                          {selectedProject.env.substring(0, 3)}
                        </span>
                        <span className="text-slate-500 ml-0.5">▼</span>
                      </button>
                      {isHeaderSwitcherOpen && (
                        <>
                          <div className="fixed inset-0 z-40" onClick={() => setIsHeaderSwitcherOpen(false)} />
                          <div className="absolute right-0 mt-2 w-72 rounded-2xl border border-slate-900 bg-slate-950/90 backdrop-blur-xl p-3 shadow-2xl z-50 animate-in fade-in slide-in-from-top-2 duration-200">
                            <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500 px-3 py-1.5 border-b border-slate-900 mb-2">
                              Switch Workspace
                            </div>
                            <div className="max-h-72 overflow-y-auto space-y-3 pr-1">
                              {tenants.map((t) => {
                                const tenantProjects = projectsByTenant[t.id] || [];
                                return (
                                  <div key={t.id} className="space-y-1">
                                    <div className="flex items-center gap-1.5 px-3 py-1 text-xs font-bold text-slate-400">
                                      <Building className="size-3 text-indigo-400" />
                                      <span className="truncate">{t.name}</span>
                                    </div>
                                    <div className="space-y-0.5 pl-3">
                                      {tenantProjects.length > 0 ? (
                                        tenantProjects.map((p) => {
                                          const isSelected = selectedTenant.id === t.id && selectedProject.id === p.id;
                                          return (
                                            <button
                                              key={p.id}
                                              onClick={() => onSelectWorkspace(t, p)}
                                              className={`w-full text-left flex items-center justify-between px-3 py-1.5 rounded-lg text-xs transition-all duration-150 ${
                                                isSelected
                                                  ? 'bg-indigo-600/10 text-indigo-300 font-medium border border-indigo-500/20'
                                                  : 'hover:bg-slate-900 text-slate-400 hover:text-slate-200 border border-transparent'
                                              }`}
                                            >
                                              <div className="flex items-center gap-2">
                                                <Layers className="size-3 text-violet-400" />
                                                <span className="truncate max-w-[120px]">{p.name}</span>
                                              </div>
                                              <span className="text-[9px] uppercase font-mono px-1 rounded-sm bg-slate-900 text-slate-500 border border-slate-800">
                                                {p.env}
                                              </span>
                                            </button>
                                          );
                                        })
                                      ) : (
                                        <div className="text-[10px] text-slate-600 italic px-3 py-1">
                                          No projects found
                                        </div>
                                      )}
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                            <div className="border-t border-slate-900 mt-2 pt-2 px-1">
                              <a
                                href="#bootstrap-workspace"
                                onClick={() => setIsHeaderSwitcherOpen(false)}
                                className="w-full h-8 px-3 rounded-lg border border-slate-800 hover:bg-slate-900 text-slate-400 hover:text-white text-xs font-medium transition flex items-center justify-center gap-1"
                              >
                                <Rocket className="size-3" /> New Workspace
                              </a>
                            </div>
                          </div>
                        </>
                      )}
                    </div>
                  )}
                  {loadingDashboard ? (
                    <div className="animate-spin size-5 border-2 border-white/20 border-t-white rounded-full" />
                  ) : dashboardUrl ? (
                    <Link
                      href={dashboardUrl}
                      className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-sm font-medium transition shadow-md shadow-indigo-600/10"
                    >
                      Dashboard <ArrowRight className="size-4" />
                    </Link>
                  ) : (
                    <a
                      href="#bootstrap-workspace"
                      className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-sm font-medium transition shadow-md shadow-indigo-600/10"
                    >
                      Create Workspace
                    </a>
                  )}
                  <button
                    onClick={onSignOut}
                    className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-slate-800 hover:bg-slate-900 text-slate-400 hover:text-white text-sm font-medium transition"
                  >
                    <LogOut className="size-4" /> Sign out
                  </button>
                </>
              ) : (
                <>
                  <Link
                    href="/login"
                    className="text-sm font-medium text-slate-400 hover:text-white transition"
                  >
                    Sign in
                  </Link>
                  <Link
                    href="/signup"
                    className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-sm font-medium transition shadow-md shadow-indigo-600/10"
                  >
                    Create account
                  </Link>
                </>
              )}
            </>
          )}
        </div>
      </div>
    </header>
  );
}
