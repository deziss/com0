// Storybook config — used by both local dev and Chromatic visual
// regression in CI. Stories live next to their components as
// `*.stories.tsx`; the dashboard's design system primitives + the
// non-trivial composites (eval suite panel, agent graph canvas)
// each ship a story file.

import type { StorybookConfig } from '@storybook/nextjs';

const config: StorybookConfig = {
  framework: { name: '@storybook/nextjs', options: {} },
  stories: [
    '../components/**/*.stories.@(tsx|mdx)',
    '../app/**/*.stories.@(tsx|mdx)',
  ],
  addons: [
    '@storybook/addon-essentials',
    '@storybook/addon-a11y',
    '@storybook/addon-interactions',
    '@chromatic-com/storybook',
  ],
  features: { experimentalRSC: true },
  docs: { autodocs: 'tag' },
  staticDirs: ['../public'],
};

export default config;
