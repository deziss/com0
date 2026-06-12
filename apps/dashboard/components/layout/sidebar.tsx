'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { 
  Home, Send, MessageSquare, MessagesSquare, FileText, 
  Workflow, Users, ShieldAlert, Radio, Bot, Library, 
  Wrench, LineChart, ScrollText, Webhook, ShieldCheck, 
  UsersRound, CreditCard, Settings, Layers, Building, Rocket
} from 'lucide-react';
import { useSidebar } from './sidebar-context';
import { apiBase } from '@/lib/utils';

interface Tenant {
  id: string;
  name: string;
  slug: string;
}

interface Project {
  id: string;
  name: string;
  slug: string;
  env: string;
}

interface NavItem {
  slug: string;
  label: string;
  icon: React.ElementType;
}

interface NavGroup {
  label: string | null;
  items: NavItem[];
}

const NAV: NavGroup[] = [
  {
    label: null,
    items: [{ slug: 'overview', label: 'Overview', icon: Home }],
  },
  {
    label: 'Send',
    items: [
      { slug: 'compose', label: 'Compose', icon: Send },
      { slug: 'messages', label: 'Messages', icon: MessageSquare },
      { slug: 'conversations', label: 'Conversations', icon: MessagesSquare },
      { slug: 'templates', label: 'Templates', icon: FileText },
      { slug: 'workflows', label: 'Workflows', icon: Workflow },
    ],
  },
  {
    label: 'Audience',
    items: [
      { slug: 'contacts', label: 'Contacts', icon: Users },
      { slug: 'suppression', label: 'Suppression list', icon: ShieldAlert },
    ],
  },
  {
    label: 'Channels',
    items: [{ slug: 'channels', label: 'Channels & senders', icon: Radio }],
  },
  {
    label: 'AI',
    items: [
      { slug: 'agents', label: 'Agents', icon: Bot },
      { slug: 'knowledge', label: 'Knowledge bases', icon: Library },
      { slug: 'tools', label: 'Agent tools', icon: Wrench },
    ],
  },
  {
    label: 'Observability',
    items: [
      { slug: 'analytics', label: 'Analytics', icon: LineChart },
      { slug: 'logs', label: 'Logs', icon: ScrollText },
      { slug: 'webhooks', label: 'Webhooks', icon: Webhook },
      { slug: 'audit', label: 'Audit log', icon: ShieldCheck },
    ],
  },
  {
    label: 'Admin',
    items: [
      { slug: 'team', label: 'Team', icon: UsersRound },
      { slug: 'billing', label: 'Billing', icon: CreditCard },
      { slug: 'settings', label: 'Settings', icon: Settings },
    ],
  },
];

interface SidebarProps {
  tenant: string;
  project: string;
  base: string;
}

export function Sidebar({ tenant, project, base }: SidebarProps) {
  const { isCollapsed } = useSidebar();
  const pathname = usePathname();
  const router = useRouter();

  const [tenants, setTenants] = useState<Tenant[]>([]);
  const [projectsByTenant, setProjectsByTenant] = useState<Record<string, Project[]>>({});
  const [isSwitcherOpen, setIsSwitcherOpen] = useState(false);

  useEffect(() => {
    const token = sessionStorage.getItem('com0_access');
    if (!token) return;

    fetch(`${apiBase}/v1/tenants`, {
      headers: { Authorization: `Bearer ${token}` }
    })
      .then(res => res.json())
      .then((data: Tenant[]) => {
        if (!Array.isArray(data)) return;
        setTenants(data);
        const mapping: Record<string, Project[]> = {};
        Promise.all(
          data.map(t =>
            fetch(`${apiBase}/v1/tenants/${t.id}/projects`, {
              headers: { Authorization: `Bearer ${token}` }
            })
              .then(res => res.json())
              .then((pData: Project[]) => {
                mapping[t.id] = Array.isArray(pData) ? pData : [];
              })
              .catch(() => { mapping[t.id] = []; })
          )
        ).then(() => {
          setProjectsByTenant(mapping);
        });
      })
      .catch(err => console.error('Failed to load workspaces', err));
  }, []);

  const handleSwitch = (t: Tenant, p: Project) => {
    setIsSwitcherOpen(false);
    router.push(`/${t.slug}/${p.slug}/overview`);
  };

  return (
    <aside
      className={`border-r border-(--color-border) bg-(--color-bg-elevated) sticky top-0 h-screen overflow-y-auto overflow-x-hidden flex flex-col transition-all duration-300 ease-in-out ${
        isCollapsed ? 'w-16 px-2 py-4' : 'w-64 p-4'
      }`}
    >
      {/* Brand / Logo Area */}
      <div className={`flex items-center gap-3 mb-6 ${isCollapsed ? 'justify-center' : 'px-2'}`}>
        <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-(--color-brand-600) text-white shadow-sm">
          <Layers className="size-5" />
        </div>
        {!isCollapsed && (
          <div className="flex flex-col truncate">
            <span className="font-bold tracking-tight text-(--color-fg)">com0</span>
          </div>
        )}
      </div>

      {/* Project Selector / Info */}
      <div className={`relative mb-6 ${isCollapsed ? 'mx-auto' : ''}`}>
        <button 
          onClick={() => !isCollapsed && setIsSwitcherOpen(!isSwitcherOpen)}
          className={`w-full text-left rounded-lg bg-(--color-bg-muted)/50 border border-(--color-border)/50 hover:bg-(--color-bg-muted) transition-colors ${isCollapsed ? 'p-1 mx-auto block cursor-default' : 'px-3 py-2.5 flex items-center justify-between cursor-pointer'}`}
        >
          {isCollapsed ? (
            <div className="flex size-8 items-center justify-center rounded bg-(--color-bg-elevated) shadow-sm font-semibold text-xs border border-(--color-border)">
              {project.charAt(0).toUpperCase()}
            </div>
          ) : (
            <div className="flex flex-col truncate w-full pr-2">
              <p className="text-[10px] uppercase tracking-wider text-(--color-fg-muted) font-semibold">Project</p>
              <p className="text-sm font-semibold truncate text-(--color-fg)">{project}</p>
              <p className="text-xs text-(--color-fg-muted) truncate">in {tenant}</p>
            </div>
          )}
          {!isCollapsed && <span className="text-(--color-fg-muted) text-xs">▼</span>}
        </button>

        {!isCollapsed && isSwitcherOpen && (
          <>
            <div className="fixed inset-0 z-40" onClick={() => setIsSwitcherOpen(false)} />
            <div className="absolute left-0 top-full mt-2 w-72 rounded-2xl border border-(--color-border) bg-(--color-bg-elevated) shadow-xl z-50 animate-in fade-in slide-in-from-top-2 duration-200">
              <div className="text-[10px] font-bold uppercase tracking-wider text-(--color-fg-muted) px-3 py-2 border-b border-(--color-border)">
                Switch Workspace
              </div>
              <div className="max-h-72 overflow-y-auto space-y-3 p-2">
                {tenants.map(t => {
                  const tProjects = projectsByTenant[t.id] || [];
                  return (
                    <div key={t.id} className="space-y-1">
                      <div className="flex items-center gap-1.5 px-2 py-1 text-xs font-bold text-(--color-fg-muted)">
                        <Building className="size-3 text-indigo-400" />
                        <span className="truncate">{t.name}</span>
                      </div>
                      <div className="space-y-0.5 pl-2">
                        {tProjects.length > 0 ? tProjects.map(p => {
                          const isSelected = t.slug === tenant && p.slug === project;
                          return (
                            <button
                              key={p.id}
                              onClick={() => handleSwitch(t, p)}
                              className={`w-full text-left flex items-center justify-between px-2 py-1.5 rounded-lg text-xs transition-colors ${
                                isSelected
                                  ? 'bg-(--color-brand-500)/10 text-(--color-brand-600) font-medium border border-(--color-brand-500)/20'
                                  : 'hover:bg-(--color-bg-muted) text-(--color-fg-muted) hover:text-(--color-fg) border border-transparent'
                              }`}
                            >
                              <div className="flex items-center gap-2">
                                <Layers className="size-3 text-violet-400" />
                                <span className="truncate max-w-[120px]">{p.name}</span>
                              </div>
                              <span className="text-[9px] uppercase font-mono px-1 rounded-sm bg-(--color-bg-muted) text-(--color-fg-muted) border border-(--color-border)">
                                {p.env.substring(0,3)}
                              </span>
                            </button>
                          );
                        }) : (
                          <div className="text-[10px] text-(--color-fg-muted) italic px-2 py-1">No projects</div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </>
        )}
      </div>

      {/* Navigation */}
      <nav className="space-y-4 text-sm flex-1">
        {NAV.map((group, gi) => (
          <div key={gi} className="space-y-1">
            {group.label && !isCollapsed ? (
              <p className="px-3 mb-1.5 text-[10px] uppercase tracking-wider text-(--color-fg-muted)/60 font-semibold">
                {group.label}
              </p>
            ) : null}
            {group.label && isCollapsed ? (
              <div className="h-px bg-(--color-border)/50 mx-2 my-2" />
            ) : null}
            <div className="space-y-0.5">
              {group.items.map((item) => {
                const href = `${base}/${item.slug}`;
                const isActive = pathname === href || pathname.startsWith(`${href}/`);
                return (
                  <Link
                    key={item.slug}
                    href={href}
                    title={isCollapsed ? item.label : undefined}
                    className={`flex items-center gap-3 rounded-md transition-colors ${
                      isCollapsed ? 'justify-center px-0 py-2.5' : 'px-3 py-2'
                    } ${
                      isActive 
                        ? 'bg-(--color-brand-500)/10 text-(--color-brand-600) font-medium' 
                        : 'text-(--color-fg-muted) hover:text-(--color-fg) hover:bg-(--color-bg-muted)'
                    }`}
                  >
                    <item.icon className={`shrink-0 ${isCollapsed ? 'size-5' : 'size-4'} ${isActive ? 'text-(--color-brand-600)' : ''}`} />
                    {!isCollapsed && <span className="truncate">{item.label}</span>}
                  </Link>
                );
              })}
            </div>
          </div>
        ))}
      </nav>
    </aside>
  );
}
