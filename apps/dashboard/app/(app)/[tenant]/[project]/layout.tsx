import type { ReactNode } from 'react';
import { AuthGuard } from '@/components/auth/auth-guard';
import { Topbar } from '@/components/layout/topbar';
import { Sidebar } from '@/components/layout/sidebar';
import { SidebarProvider } from '@/components/layout/sidebar-context';

interface Props {
  children: ReactNode;
  params: Promise<{ tenant: string; project: string }>;
}

export default async function ProjectLayout({ children, params }: Props) {
  const { tenant, project } = await params;
  const base = `/${tenant}/${project}`;
  
  return (
    <AuthGuard>
      <SidebarProvider>
        <div className="flex min-h-screen w-full bg-(--color-bg)">
          <Sidebar tenant={tenant} project={project} base={base} />
          <div className="flex min-h-screen flex-1 flex-col overflow-hidden">
            <Topbar tenant={tenant} project={project} />
            <main className="flex-1 p-6 overflow-x-hidden overflow-y-auto bg-(--color-bg)">{children}</main>
          </div>
        </div>
      </SidebarProvider>
    </AuthGuard>
  );
}

