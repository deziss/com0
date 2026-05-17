// Vitest global setup.
//
// We extend `expect` with the jest-dom matchers, polyfill the few
// browser APIs jsdom doesn't ship, and configure cleanup so React tree
// teardown happens between tests automatically.

import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { afterEach, vi } from 'vitest';

afterEach(() => {
  cleanup();
});

// jsdom doesn't implement matchMedia; Tailwind's dark mode and Radix
// dialog both probe it during mount.
Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }),
});

// ResizeObserver is required by @xyflow/react and Radix popover.
class ResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
(globalThis as unknown as { ResizeObserver: typeof ResizeObserver }).ResizeObserver = ResizeObserver;

// IntersectionObserver — same justification.
class IntersectionObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
}
(globalThis as unknown as { IntersectionObserver: typeof IntersectionObserver }).IntersectionObserver =
  IntersectionObserver;

// crypto.randomUUID is on the standard, jsdom older versions miss it.
if (!('randomUUID' in (globalThis.crypto ?? {}))) {
  Object.defineProperty(globalThis, 'crypto', {
    value: {
      ...(globalThis.crypto ?? {}),
      randomUUID: () => 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
        const r = (Math.random() * 16) | 0;
        return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
      }),
    },
    writable: true,
    configurable: true,
  });
}
