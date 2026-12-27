import { defineConfig } from 'vitest/config';

// Real-Postgres suite (`pnpm test:integration`). Needs TEST_DATABASE_URL; skips without it.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/__integration__/**/*.int.test.ts'],
    // One throwaway database per file; run serially to keep the server load predictable.
    fileParallelism: false,
    hookTimeout: 60_000
  }
});
