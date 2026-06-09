'use client';

// Project-scoped top bar: workspace breadcrumb on the left, theme toggle +
// account menu on the right. Rendered by the project layout above the page
// content so every dashboard screen gets a consistent header.

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { ChevronDown, LogOut, Settings, User, PanelLeft } from 'lucide-react';
import { toast } from 'sonner';
import { ThemeToggle } from '@/components/theme/theme-toggle';
import { logout } from '@/lib/auth';
import { useSidebar } from './sidebar-context';

interface TopbarProps {
  tenant: string;
  project: string;
}

export function Topbar({ tenant, project }: TopbarProps) {
  const router = useRouter();
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const { toggleSidebar } = useSidebar();

  useEffect(() => {
    function onClick(e: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    }
    document.addEventListener('mousedown', onClick);
    return () => document.removeEventListener('mousedown', onClick);
  }, []);

  async function onLogout() {
    await logout();
    toast.success('Signed out');
    router.push('/login');
  }

  return (
    <header className="sticky top-0 z-30 flex h-14 items-center justify-between border-b border-(--color-border) bg-(--color-bg-elevated)/80 px-6 backdrop-blur-md transition-colors">
      <div className="flex items-center gap-4">
        <button
          onClick={toggleSidebar}
          className="flex size-8 items-center justify-center rounded-md text-(--color-fg-muted) hover:bg-(--color-bg-muted) hover:text-(--color-fg) transition-colors"
          aria-label="Toggle Sidebar"
        >
          <PanelLeft className="size-4.5" />
        </button>
        <nav aria-label="Breadcrumb" className="flex items-center gap-2 text-sm font-medium">
          <Link href="/" className="text-(--color-fg-muted) hover:text-(--color-fg) transition-colors">
            {tenant}
          </Link>
          <span className="text-(--color-fg-muted)/40">/</span>
          <span className="text-(--color-fg)">{project}</span>
        </nav>
      </div>

      <div className="flex items-center gap-1">
        <ThemeToggle />

        <div ref={menuRef} className="relative">
          <button
            type="button"
            onClick={() => setMenuOpen((v) => !v)}
            className="flex items-center gap-1.5 rounded-md px-2 py-1.5 text-sm hover:bg-(--color-bg-muted)"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
          >
            <span className="flex size-7 items-center justify-center rounded-full bg-(--color-brand-600) text-white">
              <User className="size-4" />
            </span>
            <ChevronDown className="size-3.5 text-(--color-fg-muted)" />
          </button>

          {menuOpen ? (
            <div
              role="menu"
              className="absolute right-0 mt-2 w-48 overflow-hidden rounded-lg border border-(--color-border) bg-(--color-bg-elevated) py-1 shadow-lg"
            >
              <Link
                href="/preferences"
                role="menuitem"
                className="flex items-center gap-2 px-3 py-2 text-sm hover:bg-(--color-bg-muted)"
                onClick={() => setMenuOpen(false)}
              >
                <User className="size-4" /> Preferences
              </Link>
              <Link
                href={`/${tenant}/${project}/settings/general`}
                role="menuitem"
                className="flex items-center gap-2 px-3 py-2 text-sm hover:bg-(--color-bg-muted)"
                onClick={() => setMenuOpen(false)}
              >
                <Settings className="size-4" /> Project settings
              </Link>
              <button
                type="button"
                role="menuitem"
                onClick={onLogout}
                className="flex w-full items-center gap-2 border-t border-(--color-border) px-3 py-2 text-left text-sm text-(--color-danger) hover:bg-(--color-bg-muted)"
              >
                <LogOut className="size-4" /> Sign out
              </button>
            </div>
          ) : null}
        </div>
      </div>
    </header>
  );
}
