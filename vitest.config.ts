import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globalSetup: './test/global-setup.ts',
    include: ['test/**/*.test.ts'],
    fileParallelism: false, // files share one database and one Redis
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
