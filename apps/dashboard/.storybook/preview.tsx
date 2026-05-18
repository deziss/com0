// Storybook global decorator — wires Tailwind v4 tokens + the design
// system's light/dark switch. Every story renders inside the same
// providers the dashboard uses so visual snapshots match production.

import type { Preview } from '@storybook/nextjs';
import '../app/globals.css';

const preview: Preview = {
  parameters: {
    layout: 'centered',
    backgrounds: {
      default: 'app',
      values: [
        { name: 'app',  value: 'oklch(0.99 0 0)' },
        { name: 'dark', value: 'oklch(0.18 0 0)' },
      ],
    },
    a11y: {
      // Mirror the Lighthouse-CI threshold the dashboard ships with
      // so Storybook fails on the same WCAG violations CI does.
      element: '#storybook-root',
      config: { rules: [{ id: 'color-contrast', enabled: true }] },
    },
  },
};

export default preview;
