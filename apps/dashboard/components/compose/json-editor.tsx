// Tiny JSON editor backed by a textarea. Live-validates JSON and surfaces a
// parse error inline. Avoids pulling in Monaco/CodeMirror until the editor
// page actually needs syntax-highlighted multi-language editing.

import { useEffect, useState } from 'react';
import { cn } from '@/lib/utils';

export function JsonEditor({
  value,
  onChange,
  rows = 14,
  placeholder,
  className,
}: {
  value: unknown;
  onChange: (next: unknown, rawText: string, ok: boolean) => void;
  rows?: number;
  placeholder?: string;
  className?: string;
}) {
  const [text, setText] = useState(() => stringify(value));
  const [error, setError] = useState<string | null>(null);

  // Re-stringify when the upstream value changes (e.g. after a save returns
  // canonical JSON). Avoid clobbering in-flight edits the user hasn't saved
  // by only pushing through when the parsed shapes don't already match.
  useEffect(() => {
    const next = stringify(value);
    try {
      const cur = JSON.parse(text) as unknown;
      if (JSON.stringify(cur) === JSON.stringify(value)) return;
    } catch {
      /* fall through and replace */
    }
    setText(next);
    setError(null);
  }, [value]);

  return (
    <div className={cn('space-y-1', className)}>
      <textarea
        rows={rows}
        value={text}
        placeholder={placeholder}
        onChange={(e) => {
          const t = e.target.value;
          setText(t);
          if (t.trim() === '') {
            setError(null);
            onChange({}, t, true);
            return;
          }
          try {
            const parsed = JSON.parse(t) as unknown;
            setError(null);
            onChange(parsed, t, true);
          } catch (err) {
            setError((err as Error).message);
            onChange(value, t, false);
          }
        }}
        spellCheck={false}
        className={cn(
          'w-full font-mono text-xs rounded-md border border-(--color-border) bg-(--color-bg) p-3',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--color-brand-500)',
          error && 'border-(--color-danger)',
        )}
      />
      {error ? (
        <p className="text-xs text-(--color-danger)">JSON: {error}</p>
      ) : null}
    </div>
  );
}

function stringify(v: unknown): string {
  if (v === undefined) return '{}';
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return '{}';
  }
}
