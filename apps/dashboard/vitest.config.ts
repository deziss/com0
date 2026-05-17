// Vitest configuration.
//
// `jsdom` environment so component tests render real DOM. The setup
// file imports @testing-library/jest-dom for the matcher extensions
// (toBeInTheDocument, toHaveAccessibleName, etc.) and stubs the
// browser globals our components touch lazily.
//
// Coverage gate matches the skill's standard: 80% line coverage on
// merged code; the CI gate uses --coverage and fails the build below
// that floor. Tests live in __tests__/ adjacent to the source they
// cover.

import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./', import.meta.url)),
    },
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./vitest.setup.ts'],
    css: false,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov', 'html'],
      // Don't fight the framework — skip Next.js scaffolding files that
      // we don't author and can't reasonably unit-test.
      exclude: [
        'node_modules/**',
        '.next/**',
        'next.config.ts',
        'codegen.ts',
        'app/**/{loading,error,not-found,layout,page}.tsx',
        '**/*.config.*',
        '**/types.ts',
        'lib/gql/**', // generated
      ],
      thresholds: {
        lines: 80,
        functions: 80,
        statements: 80,
        branches: 70,
      },
    },
    // Tests + integration tests live here; e2e/Playwright is a
    // separate runner (see tests/a11y/).
    include: ['__tests__/**/*.test.{ts,tsx}', 'components/**/*.test.{ts,tsx}', 'lib/**/*.test.{ts,tsx}'],
  },
});
