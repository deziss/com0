'use client';

import { useState, useEffect } from 'react';
import { apiBase } from '@/lib/utils';
import { toast } from 'sonner';
import { SiteHeader } from '@/components/site/site-header';
import { Hero } from '@/components/site/hero';
import { WorkspaceBootstrap } from '@/components/site/workspace-bootstrap';
import { Features } from '@/components/site/features';
import { Architecture } from '@/components/site/architecture';
import { SiteFooter } from '@/components/site/site-footer';
import type { Tenant, Project } from '@/components/site/types';

export default function HomePage() {
  const [isClient, setIsClient] = useState(false);
  const [token, setToken] = useState<string | null>(null);
  const [dashboardUrl, setDashboardUrl] = useState<string | null>(null);
  const [loadingDashboard, setLoadingDashboard] = useState(false);

  // Workspace Switcher State
  const [tenants, setTenants] = useState<Tenant[]>([]);
  const [projectsByTenant, setProjectsByTenant] = useState<Record<string, Project[]>>({});
  const [selectedTenant, setSelectedTenant] = useState<Tenant | null>(null);
  const [selectedProject, setSelectedProject] = useState<Project | null>(null);
  const [isHeaderSwitcherOpen, setIsHeaderSwitcherOpen] = useState(false);

  useEffect(() => {
    setIsClient(true);
    const storedToken = sessionStorage.getItem('com0_access');
    setToken(storedToken);
    if (storedToken) {
      fetchWorkspaces(storedToken);
    }
  }, []);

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

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col selection:bg-indigo-500/30 selection:text-white font-sans antialiased">
      {/* Decorative Glow Ambient Meshes */}
      <div className="absolute top-0 left-1/4 w-[500px] h-[500px] rounded-full bg-indigo-900/10 blur-[150px] pointer-events-none" />
      <div className="absolute top-[800px] right-10 w-[600px] h-[600px] rounded-full bg-violet-900/5 blur-[180px] pointer-events-none" />

      {/* Header */}
      <SiteHeader
        isClient={isClient}
        token={token}
        tenants={tenants}
        projectsByTenant={projectsByTenant}
        selectedTenant={selectedTenant}
        selectedProject={selectedProject}
        loadingDashboard={loadingDashboard}
        dashboardUrl={dashboardUrl}
        isHeaderSwitcherOpen={isHeaderSwitcherOpen}
        setIsHeaderSwitcherOpen={setIsHeaderSwitcherOpen}
        onSelectWorkspace={handleSelectWorkspace}
        onSignOut={handleSignOut}
      />

      {/* Main Container */}
      <main className="flex-grow">

        {/* Hero Section */}
        <Hero
          isClient={isClient}
          token={token}
          tenants={tenants}
          projectsByTenant={projectsByTenant}
          selectedTenant={selectedTenant}
          selectedProject={selectedProject}
          dashboardUrl={dashboardUrl}
          setSelectedTenant={setSelectedTenant}
          setSelectedProject={setSelectedProject}
          setDashboardUrl={setDashboardUrl}
        />

        {/* Dynamic Workspace Bootstrapper/Onboarding Section */}
        {isClient && token && !dashboardUrl && !loadingDashboard && (
          <WorkspaceBootstrap token={token} />
        )}

        {/* Features Section */}
        <Features />

        {/* Architecture & Stack Section */}
        <Architecture />
      </main>

      {/* Footer */}
      <SiteFooter />
    </div>
  );
}
