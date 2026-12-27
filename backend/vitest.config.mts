import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    globals: true,
    clearMocks: true,
    include: ['src/**/*.test.ts'],
    // Real-Postgres tests run separately via `pnpm test:integration`.
    exclude: [...configDefaults.exclude, 'src/__integration__/**']
  }
});
