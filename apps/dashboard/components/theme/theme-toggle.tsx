'use client';

// Theme switch: cycles light → dark → system, matching the next-themes
// provider in app/layout.tsx (attribute="data-theme", enableSystem). The
// design-token palette in styles/globals.css already defines the dark
// overrides under [data-theme='dark'], so flipping the attribute is all
// that's needed.

import { useEffect, useState } from 'react';
import { useTheme } from 'next-themes';
import { Monitor, Moon, Sun } from 'lucide-react';
import { Button } from '@/components/ui/button';

const ORDER = ['light', 'dark', 'system'] as const;
type ThemeChoice = (typeof ORDER)[number];

const META: Record<ThemeChoice, { icon: typeof Sun; label: string; next: string }> = {
  light: { icon: Sun, label: 'Light', next: 'dark' },
  dark: { icon: Moon, label: 'Dark', next: 'system' },
  system: { icon: Monitor, label: 'System', next: 'light' },
};

export function ThemeToggle() {
  const { theme, setTheme } = useTheme();
  const [mounted, setMounted] = useState(false);

  // next-themes resolves the active theme only on the client; render a
  // stable placeholder on the server to avoid a hydration mismatch.
  useEffect(() => setMounted(true), []);

  const current: ThemeChoice =
    mounted && (ORDER as readonly string[]).includes(theme ?? '') ? (theme as ThemeChoice) : 'system';
  const { icon: Icon, label, next } = META[current];

  return (
    <Button
      variant="ghost"
      size="icon"
      onClick={() => setTheme(next)}
      aria-label={`Theme: ${label}. Switch to ${next}.`}
      title={`Theme: ${label}`}
    >
      {mounted ? <Icon className="size-4" /> : <Monitor className="size-4" />}
    </Button>
  );
}
