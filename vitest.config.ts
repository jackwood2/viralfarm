import { defineConfig } from 'vitest/config';

// Tests are named for the requirement they prove (docs/RTM.md): tests/req-<area>-<nn>.spec.ts
export default defineConfig({
  test: {
    include: ['tests/**/*.spec.ts', 'tests/**/*.smoke.ts'],
    testTimeout: 120_000,
    hookTimeout: 120_000,
    fileParallelism: false,
    env: { DATABASE_URL: process.env.DATABASE_URL || 'postgres://viralfarm:viralfarm_local_only@127.0.0.1:54329/viralfarm_test' },
  },
});
