/// <reference types="vitest/config" />
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  build: {
    rolldownOptions: {
      output: {
        // vis-network's companions as their own chunk: it keeps the graph page's chunks under the size
        // warning, and they stay cached when only the page changes. Loaded only with the graph.
        codeSplitting: {
          // Matched on the package's own directory: pnpm repeats peer names in the store path.
          groups: [{ name: 'vis-support', test: /node_modules[\\/](vis-data|vis-util|uuid|@egjs[\\/]hammerjs|keycharm|component-emitter)[\\/]/ }],
        },
      },
    },
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: './src/test/setup.ts',
    css: false,
    include: ['src/**/*.test.{ts,tsx}'],
  },
})
