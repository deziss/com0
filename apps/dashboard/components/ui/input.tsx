import * as React from 'react';
import { cn } from '@/lib/utils';

export type InputProps = React.InputHTMLAttributes<HTMLInputElement>;

export const Input = React.forwardRef<HTMLInputElement, InputProps>(
  ({ className, ...props }, ref) => (
    <input
      ref={ref}
      className={cn(
        'h-10 w-full rounded-md border border-(--color-border) bg-(--color-bg) px-3 text-sm',
        'placeholder:text-(--color-fg-muted)',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--color-brand-500)',
        'disabled:cursor-not-allowed disabled:opacity-50',
        className,
      )}
      {...props}
    />
  ),
);
Input.displayName = 'Input';

export type TextareaProps = React.TextareaHTMLAttributes<HTMLTextAreaElement>;

export const Textarea = React.forwardRef<HTMLTextAreaElement, TextareaProps>(
  ({ className, ...props }, ref) => (
    <textarea
      ref={ref}
      className={cn(
        'min-h-[120px] w-full rounded-md border border-(--color-border) bg-(--color-bg) px-3 py-2 text-sm',
        'placeholder:text-(--color-fg-muted)',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--color-brand-500)',
        'disabled:cursor-not-allowed disabled:opacity-50',
        className,
      )}
      {...props}
    />
  ),
);
Textarea.displayName = 'Textarea';

export function Label({
  className,
  htmlFor,
  children,
  hint,
}: {
  className?: string;
  htmlFor?: string;
  children: React.ReactNode;
  hint?: string;
}) {
  return (
    <label htmlFor={htmlFor} className={cn('block space-y-1', className)}>
      <span className="text-sm font-medium">{children}</span>
      {hint ? <span className="block text-xs text-(--color-fg-muted)">{hint}</span> : null}
    </label>
  );
}
