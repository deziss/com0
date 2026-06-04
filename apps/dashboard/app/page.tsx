'use client';

import { useState, useEffect } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { 
  Sparkles, 
  Terminal, 
  Layers, 
  ShieldCheck, 
  Zap, 
  Mail, 
  MessageSquare, 
  Phone, 
  Bell, 
  ArrowRight, 
  Cpu, 
  ArrowUpRight,
  LogOut,
  Globe,
  Database,
  Code,
  CheckCircle2,
  Lock,
  Building,
  Rocket,
  ArrowRightLeft,
  Activity,
  Workflow
} from 'lucide-react';
import { apiBase } from '@/lib/utils';
import { toast } from 'sonner';

interface Tenant {
  id: string;
  slug: string;
  name: string;
}

interface Project {
  id: string;
  slug: string;
  name: string;
  env: string;
}

export default function HomePage() {
  const router = useRouter();
  const [isClient, setIsClient] = useState(false);
  const [token, setToken] = useState<string | null>(null);
  const [dashboardUrl, setDashboardUrl] = useState<string | null>(null);
  const [loadingDashboard, setLoadingDashboard] = useState(false);
  const [activeTab, setActiveTab] = useState<'typescript' | 'curl' | 'go'>('typescript');

  // Workspace Switcher State
  const [tenants, setTenants] = useState<Tenant[]>([]);
  const [projectsByTenant, setProjectsByTenant] = useState<Record<string, Project[]>>({});
  const [selectedTenant, setSelectedTenant] = useState<Tenant | null>(null);
  const [selectedProject, setSelectedProject] = useState<Project | null>(null);
  const [isHeaderSwitcherOpen, setIsHeaderSwitcherOpen] = useState(false);

  // Onboarding Workspace Wizard State
  const [tenantName, setTenantName] = useState('');
  const [tenantSlug, setTenantSlug] = useState('');
  const [projectName, setProjectName] = useState('');
  const [projectSlug, setProjectSlug] = useState('');
  const [projectEnv, setProjectEnv] = useState<'DEVELOPMENT' | 'STAGING' | 'PRODUCTION'>('DEVELOPMENT');
  const [creatingWorkspace, setCreatingWorkspace] = useState(false);

  function slugify(text: string) {
    return text
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '');
  }

  useEffect(() => {
    setIsClient(true);
    const storedToken = sessionStorage.getItem('com0_access');
    setToken(storedToken);
    if (storedToken) {
      fetchWorkspaces(storedToken);
    }
  }, []);

  useEffect(() => {
    setTenantSlug(slugify(tenantName));
  }, [tenantName]);

  useEffect(() => {
    setProjectSlug(slugify(projectName));
  }, [projectName]);

  async function fetchWorkspaces(accessToken: string) {
    setLoadingDashboard(true);
    try {
      const tenantsRes = await fetch(`${apiBase}/v1/tenants`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!tenantsRes.ok) throw new Error('Failed to fetch tenants');
      const tenantsData = await tenantsRes.json() as Tenant[];
      setTenants(tenantsData);

      if (tenantsData.length > 0) {
        const mapping: Record<string, Project[]> = {};
        
        // Fetch projects for all tenants in parallel
        await Promise.all(
          tenantsData.map(async (tenant) => {
            try {
              const projectsRes = await fetch(`${apiBase}/v1/tenants/${tenant.id}/projects`, {
                headers: { Authorization: `Bearer ${accessToken}` },
              });
              if (projectsRes.ok) {
                const projectsData = await projectsRes.json() as Project[];
                mapping[tenant.id] = projectsData;
              } else {
                mapping[tenant.id] = [];
              }
            } catch (err) {
              console.error(`Error loading projects for tenant ${tenant.slug}:`, err);
              mapping[tenant.id] = [];
            }
          })
        );
        
        setProjectsByTenant(mapping);

        // Find the first tenant with projects, or default to the first tenant
        const activeT = tenantsData.find(t => mapping[t.id] && mapping[t.id].length > 0) || tenantsData[0];
        setSelectedTenant(activeT);

        const activeProjects = mapping[activeT.id] || [];
        if (activeProjects.length > 0) {
          const activeP = activeProjects[0];
          setSelectedProject(activeP);
          setDashboardUrl(`/${activeT.slug}/${activeP.slug}/overview`);
        } else {
          setSelectedProject(null);
          setDashboardUrl(null);
        }
      } else {
        setSelectedTenant(null);
        setSelectedProject(null);
        setDashboardUrl(null);
      }
    } catch (err) {
      console.error('Error loading workspaces:', err);
    } finally {
      setLoadingDashboard(false);
    }
  }

  function handleSelectWorkspace(tenant: Tenant, project: Project) {
    setSelectedTenant(tenant);
    setSelectedProject(project);
    setDashboardUrl(`/${tenant.slug}/${project.slug}/overview`);
    setIsHeaderSwitcherOpen(false);
    toast.success(`Switched active workspace to ${tenant.name} / ${project.name}`);
  }

  function handleSignOut() {
    sessionStorage.removeItem('com0_access');
    setToken(null);
    setDashboardUrl(null);
    setTenants([]);
    setProjectsByTenant({});
    setSelectedTenant(null);
    setSelectedProject(null);
    toast.success('Signed out successfully');
  }

  async function handleCreateWorkspace(e: React.FormEvent) {
    e.preventDefault();
    if (!token) return;
    if (!tenantName || !projectName) {
      toast.error('Please enter both organization and project names');
      return;
    }
    setCreatingWorkspace(true);
    try {
      const tenantRes = await fetch(`${apiBase}/v1/tenants`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          name: tenantName,
          slug: tenantSlug || slugify(tenantName),
        }),
      });

      if (!tenantRes.ok) {
        const errData = await tenantRes.json().catch(() => ({}));
        throw new Error(errData.message || 'Failed to create organization');
      }

      const tenantData = await tenantRes.json() as { id: string; slug: string };

      const projectRes = await fetch(`${apiBase}/v1/tenants/${tenantData.id}/projects`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          name: projectName,
          slug: projectSlug || slugify(projectName),
          env: projectEnv,
        }),
      });

      if (!projectRes.ok) {
        const errData = await projectRes.json().catch(() => ({}));
        throw new Error(errData.message || 'Failed to create project');
      }

      const projectData = await projectRes.json() as { slug: string };

      toast.success('Workspace bootstrapped successfully!');
      router.push(`/${tenantData.slug}/${projectData.slug}/overview`);
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setCreatingWorkspace(false);
    }
  }

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col selection:bg-indigo-500/30 selection:text-white font-sans antialiased">
      {/* Decorative Glow Ambient Meshes */}
      <div className="absolute top-0 left-1/4 w-[500px] h-[500px] rounded-full bg-indigo-900/10 blur-[150px] pointer-events-none" />
      <div className="absolute top-[800px] right-10 w-[600px] h-[600px] rounded-full bg-violet-900/5 blur-[180px] pointer-events-none" />

      {/* Header */}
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
                                                onClick={() => handleSelectWorkspace(t, p)}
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
                      onClick={handleSignOut}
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

      {/* Main Container */}
      <main className="flex-grow">
        
        {/* Hero Section */}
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

        {/* Dynamic Workspace Bootstrapper/Onboarding Section */}
        {isClient && token && !dashboardUrl && !loadingDashboard && (
          <section id="bootstrap-workspace" className="max-w-3xl mx-auto px-6 py-12 scroll-mt-20">
            <div className="rounded-2xl border border-indigo-500/20 bg-indigo-950/20 backdrop-blur-md p-8 relative overflow-hidden">
              <div className="absolute top-0 right-0 w-[200px] h-[200px] rounded-full bg-indigo-600/10 blur-[80px] pointer-events-none" />
              
              <div className="flex items-center gap-3 mb-6">
                <div className="size-10 rounded-xl bg-indigo-500/10 border border-indigo-500/20 flex items-center justify-center text-indigo-400">
                  <Building className="size-5.5" />
                </div>
                <div>
                  <h2 className="text-xl font-bold text-white">Create your Workspace</h2>
                  <p className="text-sm text-slate-400">Let's set up your organization and first project to access the dashboard</p>
                </div>
              </div>

              <form onSubmit={handleCreateWorkspace} className="space-y-6">
                <div className="grid md:grid-cols-2 gap-6">
                  {/* Tenant Details */}
                  <div className="space-y-4">
                    <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400 border-b border-slate-900 pb-2">Organization</h3>
                    
                    <div className="space-y-1.5">
                      <label className="text-xs font-medium text-slate-400" htmlFor="tenantName">Organization Name</label>
                      <input
                        id="tenantName"
                        type="text"
                        placeholder="e.g. Acme Corp"
                        className="w-full h-10 px-3.5 rounded-xl border border-slate-800 bg-slate-950 text-sm outline-hidden focus:border-indigo-500 transition"
                        value={tenantName}
                        onChange={(e) => setTenantName(e.target.value)}
                        required
                      />
                    </div>
                    
                    <div className="space-y-1.5">
                      <label className="text-xs font-medium text-slate-400" htmlFor="tenantSlug">Organization Slug (Kebab-case)</label>
                      <input
                        id="tenantSlug"
                        type="text"
                        placeholder="acme-corp"
                        className="w-full h-10 px-3.5 rounded-xl border border-slate-800 bg-slate-950/50 text-xs font-mono outline-hidden focus:border-indigo-500 transition"
                        value={tenantSlug}
                        onChange={(e) => setTenantSlug(slugify(e.target.value))}
                        required
                      />
                    </div>
                  </div>

                  {/* Project Details */}
                  <div className="space-y-4">
                    <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400 border-b border-slate-900 pb-2">First Project</h3>

                    <div className="space-y-1.5">
                      <label className="text-xs font-medium text-slate-400" htmlFor="projectName">Project Name</label>
                      <input
                        id="projectName"
                        type="text"
                        placeholder="e.g. Production Comms"
                        className="w-full h-10 px-3.5 rounded-xl border border-slate-800 bg-slate-950 text-sm outline-hidden focus:border-indigo-500 transition"
                        value={projectName}
                        onChange={(e) => setProjectName(e.target.value)}
                        required
                      />
                    </div>

                    <div className="space-y-1.5">
                      <label className="text-xs font-medium text-slate-400" htmlFor="projectSlug">Project Slug (Kebab-case)</label>
                      <input
                        id="projectSlug"
                        type="text"
                        placeholder="production-comms"
                        className="w-full h-10 px-3.5 rounded-xl border border-slate-800 bg-slate-950/50 text-xs font-mono outline-hidden focus:border-indigo-500 transition"
                        value={projectSlug}
                        onChange={(e) => setProjectSlug(slugify(e.target.value))}
                        required
                      />
                    </div>

                    <div className="space-y-1.5">
                      <label className="text-xs font-medium text-slate-400">Environment</label>
                      <div className="flex gap-2">
                        {['DEVELOPMENT', 'STAGING', 'PRODUCTION'].map((env) => (
                          <button
                            key={env}
                            type="button"
                            onClick={() => setProjectEnv(env as any)}
                            className={`flex-1 h-9 rounded-lg text-xs font-semibold transition border ${
                              projectEnv === env 
                                ? 'bg-indigo-600 border-indigo-500 text-white' 
                                : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-slate-200'
                            }`}
                          >
                            {env}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                </div>

                <div className="pt-4 border-t border-slate-900 flex justify-end">
                  <button
                    type="submit"
                    className="px-6 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-sm font-medium transition flex items-center gap-2 shadow-md shadow-indigo-600/10"
                    disabled={creatingWorkspace}
                  >
                    {creatingWorkspace ? (
                      <>
                        <span className="animate-spin size-4 border-2 border-white/30 border-t-white rounded-full" />
                        Bootstrapping workspace…
                      </>
                    ) : (
                      <>
                        Launch Workspace <Rocket className="size-4" />
                      </>
                    )}
                  </button>
                </div>
              </form>
            </div>
          </section>
        )}

        {/* Features Section */}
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

        {/* Architecture & Stack Section */}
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
      </main>

      {/* Footer */}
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
    </div>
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
