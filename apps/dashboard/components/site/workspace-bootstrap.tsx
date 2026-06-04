'use client';

import { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { Building, Rocket } from 'lucide-react';
import { apiBase } from '@/lib/utils';
import { toast } from 'sonner';

function slugify(text: string) {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

interface WorkspaceBootstrapProps {
  token: string | null;
}

export function WorkspaceBootstrap({ token }: WorkspaceBootstrapProps) {
  const router = useRouter();

  const [tenantName, setTenantName] = useState('');
  const [tenantSlug, setTenantSlug] = useState('');
  const [projectName, setProjectName] = useState('');
  const [projectSlug, setProjectSlug] = useState('');
  const [projectEnv, setProjectEnv] = useState<'DEVELOPMENT' | 'STAGING' | 'PRODUCTION'>('DEVELOPMENT');
  const [creatingWorkspace, setCreatingWorkspace] = useState(false);

  useEffect(() => {
    setTenantSlug(slugify(tenantName));
  }, [tenantName]);

  useEffect(() => {
    setProjectSlug(slugify(projectName));
  }, [projectName]);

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
  );
}
