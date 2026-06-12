import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

import { format } from 'date-fns';

export const apiBase = process.env.NEXT_PUBLIC_API_BASE_URL ?? '/api';

export function formatDate(date: string | Date | number): string {
  if (!date) return '';
  return format(new Date(date), 'MMM d, yyyy h:mm a');
}

