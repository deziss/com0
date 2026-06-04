'use client';

// Appearance settings — a roomier theme picker than the topbar toggle.
// Backed by next-themes (attribute="data-theme"); selection persists in
// localStorage via the provider, so it survives reloads and follows the
// user across projects.

import { useEffect, useState } from 'react';
import { useTheme } from 'next-themes';
import { Check, Monitor, Moon, Sun } from 'lucide-react';

const OPTIONS = [
  { value: 'light', label: 'Light', icon: Sun, hint: 'Always the light palette.' },
  { value: 'dark', label: 'Dark', icon: Moon, hint: 'Always the dark palette.' },
  { value: 'system', label: 'System', icon: Monitor, hint: 'Follow your OS setting.' },
] as const;

export default function AppearanceSettingsPage() {
  const { theme, setTheme } = useTheme();
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  const active = mounted ? (theme ?? 'system') : 'system';

  return (
    <div className="space-y-5">
      <header>
        <h1 className="text-2xl font-semibold">Appearance</h1>
        <p className="text-sm text-(--color-fg-muted)">Choose how the dashboard looks on this device.</p>
      </header>

      <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-5">
        <fieldset>
          <legend className="mb-3 text-sm font-medium">Theme</legend>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            {OPTIONS.map((opt) => {
              const Icon = opt.icon;
              const selected = active === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setTheme(opt.value)}
                  aria-pressed={selected}
                  className={[
                    'flex flex-col items-start gap-2 rounded-lg border p-4 text-left transition-colors',
                    selected
                      ? 'border-(--color-brand-600) bg-(--color-brand-600)/5'
                      : 'border-(--color-border) hover:bg-(--color-bg-muted)',
                  ].join(' ')}
                >
                  <div className="flex w-full items-center justify-between">
                    <Icon className="size-5" />
                    {selected ? <Check className="size-4 text-(--color-brand-600)" /> : null}
                  </div>
                  <span className="text-sm font-medium">{opt.label}</span>
                  <span className="text-xs text-(--color-fg-muted)">{opt.hint}</span>
                </button>
              );
            })}
          </div>
        </fieldset>
      </section>
    </div>
  );
}
