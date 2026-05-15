import { defineConfig } from 'tsup';

export default defineConfig([
  // ESM client SDK — for apps that bundle their own UI.
  {
    entry: { index: 'src/index.ts' },
    format: ['esm'],
    dts: true,
    sourcemap: true,
    clean: true,
    target: 'es2022',
    platform: 'browser',
  },
  // Standalone widget bundle — IIFE, drops a com0Chat global so customers
  // can paste the loader script without a build step.
  {
    entry: { widget: 'src/widget.ts' },
    format: ['iife'],
    globalName: 'com0Chat',
    dts: false,
    sourcemap: true,
    minify: true,
    target: 'es2017',
    platform: 'browser',
    outExtension() {
      return { js: '.js' };
    },
  },
]);
